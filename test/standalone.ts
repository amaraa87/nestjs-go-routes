// Run as its own process by lifecycle.test.ts, so that it can be killed.
import 'reflect-metadata';
import { Controller, Get, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { GoHandler, GoRoutesModule } from '../src/index.js';

@Controller()
class CountController {
  @Get('count') @GoHandler('count') count() {}
}

@Module({
  imports: [GoRoutesModule.forRoot({ binary: process.argv[2] as string })],
  controllers: [CountController],
})
class AppModule {}

void (async () => {
  const app = await NestFactory.create(AppModule, { logger: false });
  await app.listen(0, '127.0.0.1');
  console.log(app.getHttpServer().address().port);
})();
