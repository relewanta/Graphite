import { BadRequestException, Body, Controller, Get, Header, HttpCode, Param, ParseUUIDPipe, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import { MiniappService } from './miniapp.service.js';
import { TelegramGuard } from './telegram.guard.js';
import type { MiniappRequest } from './telegram.guard.js';

@Controller('api/miniapp')
@UseGuards(TelegramGuard)
export class MiniappController {
  constructor(private readonly miniapp: MiniappService) {}

  @Get()
  status(@Req() request: MiniappRequest, @Query('onboarding') onboarding: unknown, @Res({ passthrough: true }) response: { setHeader(name: string, value: string): void }) {
    response.setHeader('Cache-Control', 'no-store');
    return onboarding === '1'
      ? this.miniapp.statusWithOnboarding(request.telegramId, request.telegramProfile)
      : this.miniapp.status(request.telegramId, request.telegramProfile);
  }

  @Post('onboarding/complete')
  @HttpCode(200)
  completeOnboarding(@Req() request: MiniappRequest) {
    return this.miniapp.completeOnboarding(request.telegramId);
  }

  @Get('history')
  history(@Req() request: MiniappRequest) {
    return this.miniapp.history(request.telegramId);
  }

  @Get('white-traffic')
  whiteQuota(@Req() request: MiniappRequest, @Res({ passthrough: true }) response: { setHeader(name: string, value: string): void }) {
    response.setHeader('Cache-Control', 'no-store');
    return this.miniapp.whiteQuota(request.telegramId);
  }

  @Post('white-traffic/package')
  @HttpCode(200)
  buyWhitePackage(@Req() request: MiniappRequest, @Body() body: unknown) {
    // Older miniapp sessions buy the first package without sending a body.
    if (body === undefined || (body && typeof body === 'object' && !Array.isArray(body) && Object.keys(body).length === 0)) {
      return this.miniapp.buyWhitePackage(request.telegramId);
    }
    if (!body || typeof body !== 'object' || !('bytes' in body) || typeof body.bytes !== 'number' ||
        !Number.isSafeInteger(body.bytes) || body.bytes <= 0) throw new BadRequestException();
    return this.miniapp.buyWhitePackage(request.telegramId, body.bytes);
  }

  @Get('devices')
  @Header('Cache-Control', 'no-store')
  devices(@Req() request: MiniappRequest) {
    return this.miniapp.devices(request.telegramId);
  }

  @Get('access-operations')
  @Header('Cache-Control', 'no-store')
  accessOperation(@Req() request: MiniappRequest) {
    return this.miniapp.accessOperation(request.telegramId);
  }

  @Get('access-operations/:id')
  @Header('Cache-Control', 'no-store')
  accessOperationById(@Req() request: MiniappRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.miniapp.accessOperation(request.telegramId, id.toLowerCase());
  }

  @Post('devices/:deviceId/detach/:id')
  @HttpCode(202)
  detach(@Req() request: MiniappRequest, @Param('deviceId') deviceId: string, @Param('id', ParseUUIDPipe) id: string) {
    if (!/^[\w-]{43}$/.test(deviceId)) throw new BadRequestException();
    return this.miniapp.changeAccess(request.telegramId, id.toLowerCase(), deviceId);
  }

  @Post('subscription/rotate/:id')
  @HttpCode(202)
  rotate(@Req() request: MiniappRequest, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    if (!body || typeof body !== 'object' || !('confirmed' in body) || body.confirmed !== true) throw new BadRequestException();
    return this.miniapp.changeAccess(request.telegramId, id.toLowerCase(), null);
  }

  @Post('devices/purchase')
  @HttpCode(200)
  buyDevices(@Req() request: MiniappRequest, @Body() body: unknown) {
    if (!body || typeof body !== 'object' || !('quantity' in body) ||
        typeof body.quantity !== 'number' || !Number.isInteger(body.quantity) ||
        body.quantity < 1 || body.quantity > 7) throw new BadRequestException();
    return this.miniapp.buyDevices(request.telegramId, body.quantity);
  }

  @Post('devices/reduction')
  @HttpCode(200)
  reduceDevices(@Req() request: MiniappRequest, @Body() body: unknown) {
    if (!body || typeof body !== 'object' || !('limit' in body) ||
        (body.limit !== null && (typeof body.limit !== 'number' || !Number.isInteger(body.limit) ||
          body.limit < 3 || body.limit > 9))) throw new BadRequestException();
    return this.miniapp.reduceDevices(request.telegramId, body.limit);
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
