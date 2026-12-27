import { Controller, Get, Post, Req, Res, UseGuards } from '@nestjs/common';
import { MiniappService } from './miniapp.service.js';
import { TelegramGuard } from './telegram.guard.js';
import type { MiniappRequest } from './telegram.guard.js';

@Controller('api/miniapp')
@UseGuards(TelegramGuard)
export class MiniappController {
  constructor(private readonly miniapp: MiniappService) {}

  @Get()
  status(@Req() request: MiniappRequest) {
    return this.miniapp.status(request.telegramId);
  }

  @Post('trial')
  async activate(
    @Req() request: MiniappRequest,
    @Res({ passthrough: true }) response: { status(code: number): void },
  ) {
    const trial = await this.miniapp.activate(request.telegramId);
    response.status(trial.status === 'pending' ? 202 : 200);
    return trial;
  }
}
