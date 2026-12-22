import assert from 'node:assert/strict';
import type { ServerResponse } from 'node:http';
import { connect } from 'node:http2';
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
import { call, startApp } from './support.js';

class CookieGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    context.switchToHttp().getResponse().header('set-cookie', 'guard=1');
    return true;
  }
}

@Controller()
class C {
  @Get('echo') @GoHandler('echo') echo() {}
  @Put('echo') @GoHandler('echo') putEcho() {}
  @Post('redirect') @UseGuards(CookieGuard) @GoHandler('redirect') cookies() {}
}
const controllers = [C];

/** Sends one request over HTTP/2, where a body needs no header that announces it. */
async function http2Call(port: number, headers: Record<string, string>, body?: string) {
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
      if (body !== undefined) stream.end(body);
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
      const text = await http2Call(t.port, { ...headers, 'content-type': 'text/plain' }, 'a');
      assert.equal(text.status, 415);
    } finally {
      await t.close();
    }
  });
});
