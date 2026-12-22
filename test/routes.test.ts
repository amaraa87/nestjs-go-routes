import assert from 'node:assert/strict';
import type { ServerResponse } from 'node:http';
import { after, before, describe, it } from 'node:test';
import {
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  Injectable,
  Module,
  Patch,
  Post,
  Put,
  UseGuards,
  UseInterceptors,
  type CallHandler,
  type CanActivate,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { tap } from 'rxjs';
import { GoHandler } from '../src/index.js';
import { call, PLATFORMS, postJson, startApp, type Platform, type TestApp } from './support.js';

const trace: string[] = [];
const unbound = (): never => {
  throw new Error('controller body ran');
};

function guard(name: string) {
  @Injectable()
  class TracingGuard implements CanActivate {
    canActivate(context: ExecutionContext): boolean {
      const req = context.switchToHttp().getRequest();
      trace.push(name);
      if (req.headers['x-reject'] === name) throw new ForbiddenException();
      req.user = { id: 7, name: 'Бат' };
      return true;
    }
  }
  return TracingGuard;
}

function interceptor(name: string) {
  @Injectable()
  class TracingInterceptor implements NestInterceptor {
    intercept(_: ExecutionContext, next: CallHandler) {
      trace.push(`${name}:before`);
      return next.handle().pipe(tap(() => trace.push(`${name}:after`)));
    }
  }
  return TracingInterceptor;
}

@Controller('guarded')
@UseGuards(guard('controller'))
@UseInterceptors(interceptor('controller'))
class GuardedController {
  @Get('go')
  @UseGuards(guard('method'))
  @GoHandler('count')
  @UseInterceptors(interceptor('method'))
  go() {
    return unbound();
  }

  @Get('ts')
  ts() {
    return { runtime: 'typescript' };
  }
}

// In a module that does not import GoRoutesModule, as in a real application.
@Controller()
class PlainController {
  @Get('echo') @GoHandler('echo') echo() {
    return unbound();
  }
  @Post('echo') @GoHandler('echo') postEcho() {
    return unbound();
  }
  @Put('echo') @GoHandler('echo') putEcho() {
    return unbound();
  }
  @Patch('echo') @GoHandler('echo') patchEcho() {
    return unbound();
  }
  @Delete('echo') @GoHandler('echo') deleteEcho() {
    return unbound();
  }
  @Get('status') @GoHandler('status') status() {
    return unbound();
  }
  @Post('status') @HttpCode(202) @GoHandler('status') postStatus() {
    return unbound();
  }
  @Get('empty') @GoHandler('empty') empty() {
    return unbound();
  }
  @Post('empty') @GoHandler('empty') postEmpty() {
    return unbound();
  }
  @Get('panics') @GoHandler('panics') panics() {
    return unbound();
  }
  @Get('big') @GoHandler('big') big() {
    return unbound();
  }
  @Get('badjson') @GoHandler('badjson') badjson() {
    return unbound();
  }
  @Get('html') @GoHandler('html') html() {
    return unbound();
  }
  @Get('text') @GoHandler('text') text() {
    return unbound();
  }
  @Post('text') @HttpCode(203) @GoHandler('text') bigNumber() {
    return unbound();
  }
  @Get('headers') @GoHandler('headers') headers() {
    return unbound();
  }
  @Post('headers') @GoHandler('headers') splitting() {
    return unbound();
  }
  @Get('redirect') @GoHandler('redirect') redirect() {
    return unbound();
  }
  @Post('redirect') @GoHandler('redirect') shared() {
    return unbound();
  }
  @Get('env') @GoHandler('env') env() {
    return unbound();
  }
}

@Module({ controllers: [PlainController] })
class PlainModule {}

// Fastify knows only wildcards without a name.
@Controller()
class ExpressWildcard {
  @Get('items/:id/files/*rest') @GoHandler('items') items() {
    return unbound();
  }
}
@Controller()
class FastifyWildcard {
  @Get('items/:id/files/*') @GoHandler('items') items() {
    return unbound();
  }
}

const routes = (platform: Platform) => () => {
  const start = (
    parts: Parameters<typeof startApp>[0],
    options: Parameters<typeof startApp>[1],
    configure?: Parameters<typeof startApp>[2],
    appOptions?: Parameters<typeof startApp>[3],
  ) => startApp(parts, options, configure, appOptions, platform);

  let t: TestApp;
  before(async () => {
    t = await start(
      {
        controllers: [
          GuardedController,
          platform === 'fastify' ? FastifyWildcard : ExpressWildcard,
        ],
        imports: [PlainModule],
        providers: [{ provide: APP_GUARD, useClass: guard('global') }],
      },
      {
        maxRequestBytes: 2_000,
        maxResponseBytes: 100_000,
        forwardRequestHeaders: ['X-Custom'],
        forwardResponseHeaders: ['X-Allowed'],
        identity: async (context) => context.switchToHttp().getRequest().user,
      },
    );
  });
  after(() => t.close());

  it('runs every guard and reachable interceptor, and never the controller body', async () => {
    trace.length = 0;
    const res = await call(t.port, '/guarded/go');
    assert.equal(res.status, 200);
    assert.deepEqual(trace, [
      'global',
      'controller',
      'method',
      'controller:before',
      'method:before',
      'method:after',
      'controller:after',
    ]);
  });

  it('makes no Go call when a global, controller or method guard rejects', async () => {
    const first = (await call(t.port, '/guarded/go')).json.calls;
    for (const name of ['global', 'controller', 'method']) {
      const res = await call(t.port, '/guarded/go', { headers: { 'x-reject': name } });
      assert.equal(res.status, 403);
    }
    assert.equal((await call(t.port, '/guarded/go')).json.calls, first + 1);
  });

  it('serves repeated and concurrent requests from one process', async () => {
    const replies = await Promise.all(
      Array.from({ length: 40 }, () => call(t.port, '/guarded/go')),
    );
    assert.equal(new Set(replies.map((r) => r.json.pid)).size, 1);
    assert.equal(new Set(replies.map((r) => r.json.calls)).size, 40);
  });

  it('leaves TypeScript routes alone', async () => {
    const res = await call(t.port, '/guarded/ts');
    assert.deepEqual([res.status, res.json], [200, { runtime: 'typescript' }]);
  });

  it('passes path, repeated query keys, Unicode and the deadline', async () => {
    const path = `/echo?tag=a&tag=b&q=${encodeURIComponent('тайлан 報告 🐎')}&empty=`;
    const { json, headers } = await call(t.port, path);
    assert.equal(json.method, 'GET');
    assert.equal(json.path, '/echo');
    assert.deepEqual(json.query, { tag: ['a', 'b'], q: ['тайлан 報告 🐎'], empty: [''] });
    assert.equal(json.requestURI, path);
    assert.equal(json.hasDeadline, true);
    assert.match(headers['content-type'] ?? '', /^application\/json/);
  });

  it('passes named and wildcard parameters, decoded', async () => {
    const res = await call(t.port, `/items/${encodeURIComponent('а/б')}/files/x/y`);
    // Its name is "*" on Fastify, for @Param() too.
    const wildcard = platform === 'fastify' ? { rest: '', star: 'x/y' } : { rest: 'x/y', star: '' };
    assert.deepEqual(res.json, { id: 'а/б', ...wildcard });
  });

  it('passes a JSON body, with 201 as the default status of POST', async () => {
    const res = await postJson(t.port, '/echo', { name: 'Бат', list: [1, null] });
    assert.equal(res.status, 201);
    assert.deepEqual(JSON.parse(res.json.body), { name: 'Бат', list: [1, null] });
    assert.deepEqual(res.json.headers['Content-Type'], ['application/json']);
  });

  it('serves PUT, PATCH and DELETE, with and without a body', async () => {
    for (const method of ['PUT', 'PATCH', 'DELETE']) {
      const full = await call(t.port, '/echo?id=1', {
        method,
        body: '{"name": "Бат"}',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength('{"name": "Бат"}'),
        },
      });
      // 200 is the default of Nest for every method but POST.
      assert.deepEqual([full.status, full.json.method], [200, method], full.text);
      assert.deepEqual(JSON.parse(full.json.body), { name: 'Бат' });
      assert.deepEqual(full.json.headers['Content-Type'], ['application/json']);

      const empty = await call(t.port, '/echo', { method });
      assert.deepEqual([empty.status, empty.json.body], [200, ''], method);

      const text = await call(t.port, '/echo', {
        method,
        body: 'a=b',
        headers: { 'content-type': 'text/plain', 'content-length': 3 },
      });
      assert.equal(text.status, 415, method);
      const long = JSON.stringify(['x'.repeat(2_000)]);
      const tooLong = await call(t.port, '/echo', {
        method,
        body: long,
        headers: { 'content-type': 'application/json', 'content-length': long.length },
      });
      assert.equal(tooLong.status, 413, method);
    }
  });

  it('runs the guards before a PUT, PATCH or DELETE reaches Go', async () => {
    for (const method of ['PUT', 'PATCH', 'DELETE']) {
      const res = await call(t.port, '/echo', { method, headers: { 'x-reject': 'global' } });
      assert.equal(res.status, 403, method);
    }
  });

  it('can forward the exact bytes of a body', async () => {
    const exact = '{"id": 9007199254740993}';
    const send = (port: number, charset = '') =>
      call(port, '/echo', {
        method: 'POST',
        body: exact,
        headers: { 'content-type': `application/json${charset}` },
      });
    // What the option is for: without it, JavaScript rounds the integer.
    assert.equal((await send(t.port)).json.body, '{"id":9007199254740992}');

    const controllers = [PlainController];
    const s = await start({ controllers }, { forwardRawBody: true }, undefined, {
      rawBody: true,
    });
    try {
      assert.equal((await send(s.port, '; charset=UTF-8')).json.body, exact);
      // Nest decodes this as accountId 1, and plain ASCII bytes say 2.
      const utf7 = '{"accountId":2,"x":"+ACIALAAi-accountId+ACIAOg-1+ACwAIg-y+ACIAOgAi-"}';
      for (const parameters of [
        '; charset=utf-7',
        '; charset =utf-7',
        '; charset= utf-7',
        '; x="; charset=utf-8"; charset=utf-7',
        '; charset=utf-8; charset=utf-7',
      ]) {
        const { status, text } = await call(s.port, '/echo', {
          method: 'POST',
          body: utf7,
          headers: { 'content-type': `application/json${parameters}` },
        });
        assert.ok(status >= 400 && status < 500, `${parameters}: ${status} ${text}`);
      }
      const marked = await call(s.port, '/echo', {
        method: 'POST',
        body: `\ufeff${exact}`,
        headers: { 'content-type': 'application/json' },
      });
      assert.equal(marked.json.body, exact);
      const utf16 = await call(s.port, '/echo', {
        method: 'POST',
        body: Buffer.from(exact, 'utf16le'),
        headers: { 'content-type': 'application/json; charset=utf-16le' },
      });
      // Fastify reads every body as UTF-8, so this is no JSON to it.
      assert.equal(utf16.status, platform === 'fastify' ? 400 : 415);
      assert.equal((await call(s.port, '/echo', { method: 'POST' })).json.body, '');
    } finally {
      await s.close();
    }
    const misconfigured = await start({ controllers }, { forwardRawBody: true });
    try {
      assert.equal((await send(misconfigured.port)).status, 500);
    } finally {
      await misconfigured.close();
    }
  });

  it('accepts a POST without a body', async () => {
    const res = await call(t.port, '/echo', { method: 'POST' });
    assert.deepEqual([res.status, res.json.body], [201, '']);
  });

  it('refuses a body that nothing has parsed, and leaves an empty one to Nest', async () => {
    // Fastify answers an empty body of type JSON itself. Express takes it for none.
    const emptyStatus = platform === 'fastify' ? 400 : 201;
    const send = (port: number, body: string, framing: object) =>
      call(port, '/echo', {
        method: 'POST',
        body,
        headers: { 'content-type': 'application/json', ...framing },
      });
    const chunked = { 'transfer-encoding': 'chunked' };
    const full = await send(t.port, '{"a":1}', chunked);
    assert.deepEqual([full.status, full.json.body], [201, '{"a":1}']);
    assert.equal((await send(t.port, '', chunked)).status, emptyStatus);

    const controllers = [PlainController];
    for (const forwardRawBody of [false, true]) {
      const raw = await start({ controllers }, { forwardRawBody }, undefined, {
        rawBody: forwardRawBody,
      });
      const unparsed = await start({ controllers }, { forwardRawBody }, undefined, {
        bodyParser: false,
      });
      try {
        assert.equal((await send(raw.port, '', chunked)).status, emptyStatus);
        assert.equal((await send(raw.port, '{"a":1}', chunked)).json.body, '{"a":1}');
        for (const framing of [chunked, { 'content-length': 7 }]) {
          const res = await send(unparsed.port, '{"a":1}', framing);
          // Fastify has a parser of its own, which keeps no raw bytes.
          const expected = platform === 'fastify' && !forwardRawBody ? 201 : 500;
          assert.equal(res.status, expected, `${JSON.stringify(framing)}: ${res.text}`);
        }
        assert.equal((await call(unparsed.port, '/echo', { method: 'POST' })).status, 201);
      } finally {
        await raw.close();
        await unparsed.close();
      }
    }
  });

  it('prefers an explicit Go status over @HttpCode() and the default', async () => {
    for (const code of [200, 201, 400, 404, 409, 422, 500, 503]) {
      const get = await call(t.port, `/status?code=${code}`);
      assert.deepEqual([get.status, get.json], [code, { code }]);
      const post = await call(t.port, `/status?code=${code}`, { method: 'POST' });
      assert.deepEqual([post.status, post.json], [code, { code }]);
    }
  });

  it('keeps @HttpCode() when Go sets no status, and sends JSON without re-encoding it', async () => {
    const res = await call(t.port, '/text', { method: 'POST' });
    assert.equal(res.status, 203);
    assert.equal(res.text, '{"id": 9007199254740993, "n": 1.0}');
  });

  it('returns empty responses', async () => {
    const get = await call(t.port, '/empty');
    assert.deepEqual([get.status, get.text], [204, '']);
    assert.equal(get.headers['content-length'], undefined);
    const post = await call(t.port, '/empty', { method: 'POST' });
    assert.deepEqual([post.status, post.text], [201, '']);
  });

  it('answers HEAD from the GET handler', async () => {
    const res = await call(t.port, '/echo', { method: 'HEAD' });
    assert.deepEqual([res.status, res.text], [200, '']);
  });

  it('passes http.Error through as text', async () => {
    const res = await call(t.port, '/text');
    assert.deepEqual([res.status, res.text], [404, 'no such report\n']);
    assert.match(res.headers['content-type'] ?? '', /^text\/plain/);
  });

  it('returns only approved response headers', async () => {
    const { headers } = await call(t.port, '/headers');
    assert.equal(headers['cache-control'], 'max-age=60');
    assert.equal(headers['vary'], 'Accept, Origin');
    assert.equal(headers['x-allowed'], 'yes');
    assert.equal(headers['x-secret'], undefined);
    assert.equal(headers['set-cookie'], undefined);
    assert.equal(headers['content-length'], '2');
  });

  it('passes redirects, without the HTML page that Go adds', async () => {
    const res = await call(t.port, '/redirect');
    assert.deepEqual([res.status, res.headers.location, res.text], [302, '/elsewhere', '']);
    const withBody = await call(t.port, '/redirect?json');
    assert.deepEqual([withBody.status, withBody.json], [303, { id: 1 }]);
  });

  it('adds to Vary and Set-Cookie instead of replacing them', async () => {
    const s = await start(
      { controllers: [PlainController] },
      { forwardResponseHeaders: ['Set-Cookie'] },
      (app) => {
        app.enableCors({ origin: ['https://a.test', 'https://b.test'] });
        app.use((_req: unknown, res: ServerResponse, next: () => void) => {
          res.setHeader('set-cookie', 'nest=1');
          next();
        });
      },
    );
    try {
      const { status, headers } = await call(s.port, '/redirect', {
        method: 'POST',
        headers: { origin: 'https://a.test' },
      });
      assert.equal(status, 201);
      assert.equal(headers.vary, 'Origin, Accept-Language');
      assert.deepEqual(headers['set-cookie'], ['nest=1', 'go=1', 'go=2']);
    } finally {
      await s.close();
    }
  });

  it('refuses a header value that would split the response', async () => {
    const res = await call(t.port, '/headers', { method: 'POST' });
    assert.equal(res.status, 502);
    assert.equal(res.headers['set-cookie'], undefined);
  });

  it('answers 502 to malformed, unsupported and oversized Go responses', async () => {
    for (const path of ['/badjson', '/html', '/big']) {
      assert.equal((await call(t.port, path)).status, 502, path);
    }
  });

  it('answers 500 to a panic without its details, and keeps serving', async () => {
    const res = await call(t.port, '/panics');
    assert.equal(res.status, 500);
    assert.doesNotMatch(res.text, /secret/);
    assert.equal((await call(t.port, '/echo')).status, 200);
  });

  it('answers 413 to a body over maxRequestBytes', async () => {
    // A one-element array of a string adds four bytes.
    assert.equal((await postJson(t.port, '/empty', ['x'.repeat(1_996)])).status, 201);
    assert.equal((await postJson(t.port, '/empty', ['x'.repeat(1_997)])).status, 413);
  });

  it('answers 415 to bodies that are not JSON', async () => {
    for (const type of [
      'text/plain',
      'application/x-www-form-urlencoded',
      'multipart/form-data; boundary=x',
      'application/octet-stream',
    ]) {
      const res = await call(t.port, '/echo', {
        method: 'POST',
        body: 'a=b',
        headers: { 'content-type': type },
      });
      assert.equal(res.status, 415, type);
    }
    const untyped = await call(t.port, '/echo', { method: 'POST', body: '{}' });
    assert.equal(untyped.status, 415);
  });

  it('answers 400 to a GET or HEAD with a body', async () => {
    for (const method of ['GET', 'HEAD']) {
      const res = await call(t.port, '/echo', {
        method,
        body: '{}',
        headers: { 'content-type': 'application/json', 'content-length': 2 },
      });
      assert.equal(res.status, 400, method);
    }
  });

  it('does not let a client choose the handler, the identity or a hidden header', async () => {
    const meta = Buffer.from(
      JSON.stringify({ id: 'env', method: 'GET', url: '/', identity: { id: 1 } }),
    ).toString('base64url');
    const { json } = await call(t.port, '/echo', {
      headers: {
        'x-bridge-meta': meta,
        'x-nest-identity': '{"id":1}',
        authorization: 'Bearer secret',
        cookie: 'session=secret',
        'x-custom': 'kept',
        'x-other': 'dropped',
      },
    });
    assert.equal(json.path, '/echo');
    assert.deepEqual(json.headers, {
      'X-Custom': ['kept'],
      'X-Nest-Identity': ['{"id":7,"name":"Бат"}'],
    });
  });

  it('gives no other process a way to call Go', async () => {
    const { json } = await call(t.port, '/env');
    assert.deepEqual(json.listening, []);
    // Programs that a handler starts do not get the socket to Node.js either.
    assert.deepEqual(json.inherited, []);
  });
};

for (const platform of PLATFORMS) describe(`routes on ${platform}`, routes(platform));
