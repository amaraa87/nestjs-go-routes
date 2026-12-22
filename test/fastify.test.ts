import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { connect, constants } from 'node:http2';
import { describe, it } from 'node:test';
import {
  Controller,
  Get,
  Post,
  Put,
  UseGuards,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { GoHandler } from '../src/index.js';
import { call, logs, startApp, until } from './support.js';

class CookieGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    context.switchToHttp().getResponse().header('set-cookie', 'guard=1');
    return true;
  }
}

let letIn = () => {};
class SlowGuard implements CanActivate {
  canActivate(): Promise<boolean> {
    return new Promise((resolve) => (letIn = () => resolve(true)));
  }
}

@Controller()
class C {
  @Get('echo') @GoHandler('echo') echo() {}
  @Put('echo') @GoHandler('echo') putEcho() {}
  @Post('echo') @GoHandler('echo') postEcho() {}
  @Post('redirect') @UseGuards(CookieGuard) @GoHandler('redirect') cookies() {}
  @Get('slow') @GoHandler('slow') slow() {}
  @Post('slow') @GoHandler('slow') stats() {}
  @Get('guarded') @UseGuards(SlowGuard) @GoHandler('count') guarded() {}
  @Get('status') @GoHandler('status') status() {}
}
const controllers = [C];

/**
 * Sends one request over HTTP/2, where a body needs no header that announces it.
 * With '' as the body, only a second, empty frame tells that there is none.
 */
async function http2Call(port: number, headers: Record<string, string>, body?: string, waitMs = 0) {
  const session = connect(`http://127.0.0.1:${port}`);
  try {
    return await new Promise<{ status: number; json: any }>((resolve, reject) => {
      session.on('error', reject);
      const stream = session.request(headers, { endStream: body === undefined });
      let status = 0;
      let text = '';
      stream.on('response', (h) => (status = h[':status'] ?? 0));
      stream.on('data', (chunk) => (text += chunk));
      stream.on('error', reject);
      stream.on('end', () => resolve({ status, json: text && JSON.parse(text) }));
      if (body !== undefined) setTimeout(() => stream.end(body), waitMs);
    });
  } finally {
    session.close();
  }
}

describe('Fastify', () => {
  it('keeps the cookies of middleware and guards', async () => {
    const t = await startApp(
      { controllers },
      { forwardResponseHeaders: ['Set-Cookie'] },
      (app) =>
        app.use((_req: unknown, res: ServerResponse, next: () => void) => {
          res.setHeader('set-cookie', 'middleware=1');
          next();
        }),
      {},
      'fastify',
    );
    try {
      const { headers } = await call(t.port, '/redirect', { method: 'POST' });
      // The guard replaced the cookie of the middleware. That is how Fastify works.
      assert.deepEqual(headers['set-cookie'], ['guard=1', 'go=1', 'go=2']);
    } finally {
      await t.close();
    }
  });

  it('answers app.inject()', async () => {
    const t = await startApp({ controllers }, {}, undefined, {}, 'fastify');
    try {
      const app = t.app as NestFastifyApplication;
      const res = await app.inject({ method: 'PUT', url: '/echo?a=1', payload: { b: 2 } });
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().requestURI, '/echo?a=1');
      assert.equal(res.json().body, '{"b":2}');
    } finally {
      await t.close();
    }
  });

  it('serves HTTP/2, where a body may have no length', async () => {
    const adapter = new FastifyAdapter({ http2: true } as object);
    const t = await startApp({ controllers }, {}, undefined, {}, adapter);
    try {
      const get = await http2Call(t.port, { ':method': 'GET', ':path': '/echo' });
      assert.deepEqual([get.status, get.json.method], [200, 'GET']);
      const headers = { ':method': 'PUT', ':path': '/echo', 'content-type': 'application/json' };
      const put = await http2Call(t.port, headers, '{"a":1}');
      assert.deepEqual([put.status, put.json.body], [200, '{"a":1}']);
    } finally {
      await t.close();
    }
  });

  it('refuses the same bodies over HTTP/2 as over HTTP/1', async () => {
    const adapter = new FastifyAdapter({ http2: true } as object);
    const t = await startApp({ controllers }, {}, undefined, {}, adapter);
    const send = async (method: string, type?: string, body?: string, waitMs?: number) => {
      const headers = {
        ':method': method,
        ':path': '/echo',
        ...(type && { 'content-type': type }),
      };
      return (await http2Call(t.port, headers, body, waitMs)).status;
    };
    try {
      assert.equal(await send('POST', 'text/plain', 'a'), 415);
      // Fastify does not read these two, so their body would be lost.
      assert.equal(await send('POST', undefined, '{"a":1}'), 415);
      assert.equal(await send('GET', undefined, '{"a":1}'), 400);
      assert.equal(await send('POST'), 201);
      assert.equal(await send('POST', 'text/plain'), 201);
      for (const waitMs of [0, 50]) {
        assert.equal(await send('POST', undefined, '', waitMs), 201);
        assert.equal(await send('POST', 'text/plain', '', waitMs), 201);
        assert.equal(await send('GET', undefined, '', waitMs), 200);
        assert.equal(await send('POST', undefined, '{"a":1}', waitMs), 415);
      }
    } finally {
      await t.close();
    }
  });

  it('refuses an HTTP/2 body that a middleware has read, because Go would not get it', async () => {
    const adapter = new FastifyAdapter({ http2: true } as object);
    const read = (req: IncomingMessage, _res: unknown, next: () => void) =>
      void req.on('data', () => {}).on('end', next);
    const t = await startApp({ controllers }, {}, (app) => app.use(read), {}, adapter);
    try {
      const headers = { ':method': 'POST', ':path': '/echo' };
      assert.equal((await http2Call(t.port, headers, '{"a":1}')).status, 415);
      assert.equal((await http2Call(t.port, headers, '')).status, 201);
    } finally {
      await t.close();
    }
  });

  it('does not wait for the end of an HTTP/2 request beyond the deadline', async () => {
    const adapter = new FastifyAdapter({ http2: true } as object);
    const t = await startApp({ controllers }, { timeoutMs: 100 }, undefined, {}, adapter);
    try {
      logs.length = 0;
      const res = await http2Call(t.port, { ':method': 'POST', ':path': '/echo' }, '', 1_000);
      assert.equal(res.status, 504);
      assert.match(logs.join('\n'), /The body for Go handler "echo" took too long/);
    } finally {
      await t.close();
    }
  });

  it('notices over HTTP/2 that a client has left', async () => {
    const adapter = new FastifyAdapter({ http2: true } as object);
    const t = await startApp({ controllers }, { timeoutMs: 60_000 }, undefined, {}, adapter);
    const stats = async () =>
      (await http2Call(t.port, { ':method': 'POST', ':path': '/slow' })).json;
    const session = connect(`http://127.0.0.1:${t.port}`);
    const leave = async (path: string, once: () => boolean | Promise<boolean>, method = 'GET') => {
      const stream = session.request({ ':method': method, ':path': path });
      stream.on('error', () => {});
      await until(once, `${path} runs`);
      stream.close(constants.NGHTTP2_CANCEL);
      await new Promise((resolve) => stream.once('close', resolve));
    };
    try {
      const before = await stats();
      await leave('/slow?ms=50000', async () => (await stats()).started === before.started + 1);
      await until(
        async () => (await stats()).cancelled === before.cancelled + 1,
        'the handler is cancelled',
      );
      logs.length = 0;
      letIn = () => {};
      const none = letIn;
      await leave('/guarded', () => letIn !== none);
      await new Promise((r) => setTimeout(r, 50));
      letIn();
      // This one leaves before it has told whether a body follows.
      const sent = Date.now();
      await leave('/echo', () => Date.now() - sent > 50, 'POST');
      await new Promise((r) => setTimeout(r, 50));
      assert.deepEqual(logs, []);
    } finally {
      session.destroy();
      await t.close();
    }
  });

  it('answers 502 for a status that Fastify cannot send', async () => {
    const t = await startApp({ controllers }, {}, undefined, {}, 'fastify');
    try {
      assert.equal((await call(t.port, '/status?code=599')).status, 599);
      logs.length = 0;
      const res = await call(t.port, '/status?code=600');
      assert.equal(res.status, 502);
      assert.match(logs.join('\n'), /status 600/);
    } finally {
      await t.close();
    }
  });
});
