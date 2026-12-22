import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  All,
  Controller,
  Delete,
  Get,
  Head,
  Module,
  Options,
  Param,
  Redirect,
  UseInterceptors,
  type Type,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ExpressAdapter } from '@nestjs/platform-express';
import { GoHandler, GoRoutesModule } from '../src/index.js';
import { call, fixtureBinary, startApp } from './support.js';

class Noop {
  intercept(_: unknown, next: { handle(): any }) {
    return next.handle();
  }
}

describe('route validation at startup', () => {
  const rejects = (controller: Type, message: RegExp) =>
    assert.rejects(startApp({ controllers: [controller] }), message);

  it('rejects a handler that the executable lacks', () => {
    @Controller()
    class C {
      @Get() @GoHandler('not/there') a() {}
    }
    return rejects(C, /lacks handler.*GET not\/there/);
  });

  it('rejects two routes bound to one handler', () => {
    @Controller()
    class C {
      @Get('a') @GoHandler('echo') a() {}
      @Get('b') @GoHandler('echo') b() {}
    }
    return rejects(C, /C\.b: the Go handler "GET echo" is already bound by C\.a/);
  });

  it('rejects methods that a Go handler cannot have', async () => {
    @Controller()
    class C {
      @Options() @GoHandler('echo') a() {}
      @All() @GoHandler('echo') b() {}
      @Head() @GoHandler('echo') c() {}
    }
    for (const found of ['OPTIONS', 'ALL', 'HEAD']) {
      await rejects(
        C,
        new RegExp(`needs @Get\\(\\), @Post.*, @Put.*, @Patch.* or @Delete.*, found ${found}`),
      );
    }
  });

  it('rejects a method that the handler does not export', () => {
    @Controller()
    class C {
      @Delete() @GoHandler('count') a() {}
    }
    return rejects(C, /lacks handler.*DELETE count/);
  });

  it('rejects parameters, whose pipes would be skipped', () => {
    @Controller()
    class C {
      @Get(':id') @GoHandler('echo') a(@Param('id') _id: string) {}
    }
    return rejects(C, /the method has parameters/);
  });

  it('rejects interceptors that would be skipped', () => {
    @Controller()
    class C {
      @Get() @UseInterceptors(Noop) @GoHandler('echo') a() {}
    }
    return rejects(C, /interceptor declared above/);
  });

  it('rejects decorators that replace the response', () => {
    @Controller()
    class C {
      @Get() @Redirect('/x') @GoHandler('echo') a() {}
    }
    return rejects(C, /@Redirect\(\) cannot be combined/);
  });

  it('rejects unsafe handler IDs when the class is defined', () => {
    for (const id of ['', '/a', 'a/', 'a//b', '../a', 'A', 'a b', 'a/[id]']) {
      assert.throws(() => GoHandler(id), /Invalid Go handler ID/, id);
    }
  });

  it('rejects platforms other than Express and Fastify', async () => {
    @Controller()
    class C {
      @Get() @GoHandler('echo') a() {}
    }
    @Module({ imports: [GoRoutesModule.forRoot({ binary: 'x' })], controllers: [C] })
    class M {}
    class OtherAdapter extends ExpressAdapter {
      override getType() {
        return 'other';
      }
    }
    const app = await NestFactory.create(M, new OtherAdapter(), { abortOnError: false });
    await assert.rejects(app.init(), /supports Express and Fastify, not "other"/);
  });

  it('fails to start if GoRoutesModule is not imported', () => {
    @Controller()
    class C {
      @Get() @GoHandler('echo') a() {}
    }
    @Module({ controllers: [C] })
    class M {}
    return assert.rejects(async () => {
      const app = await NestFactory.create(M, { abortOnError: false });
      await app.init();
    }, /GoHandlerInterceptor/);
  });
});

describe('options', () => {
  it('rejects unusable values', () => {
    const binary = 'x';
    assert.throws(() => GoRoutesModule.forRoot({ binary: '' }), /"binary"/);
    assert.throws(() => GoRoutesModule.forRoot({ binary, timeoutMs: 0 }), /"timeoutMs"/);
    assert.throws(() => GoRoutesModule.forRoot({ binary, timeoutMs: 2 ** 31 }), /"timeoutMs"/);
    const renamed = { binary, maxConnections: 10 };
    assert.throws(() => GoRoutesModule.forRoot(renamed), /no option "maxConnections"/);
    for (const name of ['Content-Length', 'transfer-encoding', 'X-Nest-Identity']) {
      assert.throws(
        () => GoRoutesModule.forRoot({ binary, forwardRequestHeaders: [name] }),
        /cannot be forwarded/,
      );
      assert.throws(
        () => GoRoutesModule.forRoot({ binary, forwardResponseHeaders: [name] }),
        /cannot be forwarded/,
      );
    }
  });

  it('can come from a factory', async () => {
    @Controller()
    class C {
      @Get('count') @GoHandler('count') a() {}
    }
    @Module({
      imports: [
        GoRoutesModule.forRootAsync({
          inject: ['BINARY'],
          useFactory: (binary: string) => ({ binary }),
          imports: [
            {
              module: class Config {},
              providers: [{ provide: 'BINARY', useFactory: fixtureBinary }],
              exports: ['BINARY'],
            },
          ],
        }),
      ],
      controllers: [C],
    })
    class M {}
    const app = await NestFactory.create(M, { abortOnError: false });
    await app.listen(0, '127.0.0.1');
    try {
      assert.equal((await call(app.getHttpServer().address().port, '/count')).status, 200);
    } finally {
      await app.close();
    }
  });
});
