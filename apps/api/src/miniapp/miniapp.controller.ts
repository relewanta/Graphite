import { Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Req, Res, UseGuards } from '@nestjs/common';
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

  @Get('white-traffic')
  whiteQuota(@Req() request: MiniappRequest, @Res({ passthrough: true }) response: { setHeader(name: string, value: string): void }) {
    response.setHeader('Cache-Control', 'no-store');
    return this.miniapp.whiteQuota(request.telegramId);
  }

  @Post('white-traffic/package')
  @HttpCode(200)
  buyWhitePackage(@Req() request: MiniappRequest) {
    return this.miniapp.buyWhitePackage(request.telegramId);
  }

  @Post('renewal')
  @HttpCode(200)
  renewal(@Req() request: MiniappRequest) {
    return this.miniapp.renewal(request.telegramId);
  }

  @Post('orders/:id/check')
  @HttpCode(200)
  check(@Req() request: MiniappRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.miniapp.order(request.telegramId, id.toLowerCase(), 'check');
  }

  @Post('orders/:id/cancel')
  @HttpCode(200)
  cancel(@Req() request: MiniappRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.miniapp.order(request.telegramId, id.toLowerCase(), 'cancel');
  }

  @Post('orders/:id/replace')
  @HttpCode(200)
  replace(@Req() request: MiniappRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.miniapp.replace(request.telegramId, id.toLowerCase());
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
