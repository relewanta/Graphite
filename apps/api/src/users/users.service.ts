import { Injectable } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client.js';
import { DatabaseService } from '../database.service.js';

@Injectable()
export class UsersService {
  constructor(private readonly database: DatabaseService) {}

  async findByTelegramId(telegramId: number): Promise<string | undefined> {
    const identity = await this.database.client.authIdentity.findUnique({
      where: { provider_externalId: { provider: 'telegram', externalId: String(telegramId) } },
      select: { userId: true },
    });
    return identity?.userId;
  }

  async ensureTelegramUser(telegramId: number): Promise<string> {
    const existing = await this.findByTelegramId(telegramId);
    if (existing) {
      return existing;
    }

    try {
      const identity = await this.database.client.authIdentity.create({
        data: { provider: 'telegram', externalId: String(telegramId), user: { create: {} } },
        select: { userId: true },
      });
      return identity.userId;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const winner = await this.findByTelegramId(telegramId);
        if (winner) {
          return winner;
        }
      }
      throw error;
    }
  }
}
