// One application for both sides. BENCH_MODE picks who answers the workloads:
// "ts" or "go". Everything else, including the guard, is the same.
import 'reflect-metadata';
import { Controller, Get, Module, UseGuards, type CanActivate } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { GoHandler, GoRoutesModule } from 'nestjs-go-routes';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { aggregate, sieve } from './workloads.js';

class AllowGuard implements CanActivate {
  canActivate() {
    return true;
  }
}

@Controller()
@UseGuards(AllowGuard)
class TsController {
  @Get('tiny') tiny() {
    return { status: 'ok' };
  }
  @Get('sieve') sieve() {
    return sieve();
  }
  @Get('csv') csv() {
    return aggregate();
  }
}

@Controller()
@UseGuards(AllowGuard)
class GoController {
  @Get('tiny') @GoHandler('tiny') tiny() {}
  @Get('sieve') @GoHandler('sieve') sieve() {}
  @Get('csv') @GoHandler('csv') csv() {}
}

const delay = monitorEventLoopDelay({ resolution: 10 });
delay.enable();

@Controller()
class LightController {
  /** Always TypeScript: the route that heavy work gets in the way of. */
  @Get('light') light() {
    return { status: 'ok' };
  }
  /** Event-loop delay in milliseconds since the last call. */
  @Get('loop') loop() {
    const ms = (ns: number) => Math.max(0, ns / 1e6 - 10);
    const result = { p50: ms(delay.percentile(50)), p99: ms(delay.percentile(99)) };
    delay.reset();
    return result;
  }
}

const go = process.env.BENCH_MODE === 'go';

@Module({
  imports: go ? [GoRoutesModule.forRoot({ binary: process.env.BENCH_BINARY as string })] : [],
  controllers: [go ? GoController : TsController, LightController],
})
class AppModule {}

void (async () => {
  const app = await NestFactory.create(AppModule, { logger: ['error', 'fatal'] });
  app.enableShutdownHooks();
  await app.listen(Number(process.env.PORT), '127.0.0.1');
})();
