import {
  Controller,
  Get,
  HttpException,
  Param,
  ParseIntPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { GoClient, GoHandler } from 'nestjs-go-routes';
import { ReportsGuard } from './reports.guard';

@Controller('reports')
@UseGuards(ReportsGuard)
export class ReportsController {
  constructor(private readonly go: GoClient) {}

  // Answered by go/routes/reports/export/route.go.
  @Get('export')
  @GoHandler('reports/export')
  exportReport() {
    throw new Error('Go handler was not bound');
  }

  // Answered by go/routes/reports/summary/route.go.
  @Post('summary')
  @GoHandler('reports/summary')
  summary() {
    throw new Error('Go handler was not bound');
  }

  // An ordinary route. It only uses Go for the calculation, so its pipe runs.
  @Get('forecast/:year')
  async forecast(@Param('year', ParseIntPipe) year: number) {
    const result = await this.go.invoke({
      handler: 'reports/forecast',
      method: 'POST',
      body: { year },
    });
    // invoke() resolves for every status that the handler chose.
    if (result.status >= 400) throw new HttpException(result.text.trim(), result.status);
    return { requestedYear: year, forecast: result.json() };
  }

  @Get('history')
  history() {
    return { runtime: 'typescript' };
  }
}
