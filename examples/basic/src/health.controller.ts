import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { GoClient } from 'nestjs-go-routes';

@Controller('health')
export class HealthController {
  constructor(private readonly go: GoClient) {}

  @Get()
  live() {
    return { status: 'ok', runtime: 'typescript' };
  }

  @Get('ready')
  ready() {
    if (!this.go.isReady()) throw new ServiceUnavailableException();
    return { status: 'ready' };
  }
}
