import { Module } from '@nestjs/common';
import { GoRoutesModule } from 'nestjs-go-routes';
import { HealthController } from './health.controller';
import { ReportsController } from './reports.controller';
import { ReportsGuard } from './reports.guard';

@Module({
  imports: [
    GoRoutesModule.forRoot({
      binary: './dist/go-routes',
      timeoutMs: 5000,
      // Runs after the guards, so `user` is what ReportsGuard has verified.
      identity: (context) => context.switchToHttp().getRequest().user,
      watch: process.env.GO_WATCH === '1',
    }),
  ],
  controllers: [HealthController, ReportsController],
  providers: [ReportsGuard],
})
export class AppModule {}
