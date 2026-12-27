import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import type { CanActivate, ExecutionContext } from '@nestjs/common';
import { verifyTelegramUser } from '../bot/init-data.js';
import { MINIAPP_CONFIG } from './miniapp-config.js';
import type { MiniappConfig } from './miniapp-config.js';

export interface MiniappRequest {
  headers: { authorization?: string };
  telegramId: number;
}

@Injectable()
export class TelegramGuard implements CanActivate {
  constructor(@Inject(MINIAPP_CONFIG) private readonly config: MiniappConfig) {}

  canActivate(context: ExecutionContext): boolean {
    const http = context.switchToHttp();
    http.getResponse<{ setHeader(name: string, value: string): void }>()
      .setHeader('Cache-Control', 'no-store');
    const request = http.getRequest<MiniappRequest>();
    const authorization = request.headers.authorization;
    const id = authorization?.startsWith('tma ')
      ? verifyTelegramUser(authorization.slice(4), this.config.botToken)
      : undefined;
    if (id === undefined) {
      throw new UnauthorizedException('Open the miniapp again from Telegram.');
    }

    request.telegramId = id;
    return true;
  }
}
