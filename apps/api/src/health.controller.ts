import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import type { HealthResponse } from '@graphite/shared';
import { DatabaseService } from './database.service.js';

@Controller('health')
export class HealthController {
  constructor(private readonly database: DatabaseService) {}

  @Get()
  async check(): Promise<HealthResponse> {
    if (!(await this.database.isAvailable())) {
      throw new ServiceUnavailableException({ status: 'unavailable' } satisfies HealthResponse);
    }

    return { status: 'ok' };
  }
}
