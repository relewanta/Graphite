import { Injectable } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client.js';
import { DatabaseService } from '../database.service.js';

export async function lockUser(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  // Use the same transaction lock across billing and provisioning in every DB schema.
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${userId}::text, 0))`;
}

@Injectable()
export class UsersService {
  constructor(private readonly database: DatabaseService) {}

  async observeTelegram(telegramId: number, username: string | null, observedAt: Date) {
    const externalId = String(telegramId);
    const existing = await this.database.client.authIdentity.findUnique({
      where: { provider_externalId: { provider: 'telegram', externalId } },
      select: { userId: true, username: true, usernameSeenAt: true },
    });
    const normalized = username?.toLowerCase() ?? null;
    if (existing?.usernameSeenAt && (existing.usernameSeenAt > observedAt ||
        (existing.usernameSeenAt.getTime() === observedAt.getTime() && existing.username === normalized))) {
      return existing.userId;
    }
    const userId = existing?.userId ?? await this.ensureTelegramUser(telegramId);
    await this.database.client.authIdentity.updateMany({
      where: { provider: 'telegram', externalId: String(telegramId),
        OR: [{ usernameSeenAt: null }, { usernameSeenAt: { lte: observedAt } }] },
      data: { username: normalized, usernameSeenAt: observedAt },
    });
    return userId;
  }

  updateTelegramBlock(telegramId: string, blocked: boolean, at: Date) {
    return this.database.client.authIdentity.updateMany({
      where: { provider: 'telegram', externalId: telegramId,
        OR: [{ chatStatusAt: null }, { chatStatusAt: { lte: at } }] },
      data: { blockedAt: blocked ? at : null, chatStatusAt: at },
    });
  }

  async operatorSearch(query: string) {
    const matches = await this.database.client.authIdentity.findMany({
      where: { provider: 'telegram', ...(/^\d+$/.test(query) ? { externalId: query } : { username: query }) },
      select: { externalId: true, username: true, userId: true }, orderBy: { usernameSeenAt: 'desc' }, take: 25,
    });
    return matches.map(({ externalId, ...match }) => ({ ...match, telegramId: externalId }));
  }

  async snapshotBroadcastRecipients(tx: Prisma.TransactionClient, now: Date, onlyActive: boolean) {
    const recipients = await tx.authIdentity.findMany({
      where: {
        provider: 'telegram', blockedAt: null,
        ...(onlyActive ? { user: { subscription: { expiresAt: { gt: now }, panelUserId: { not: null } } } } : {}),
      }, select: { externalId: true },
    });
    return recipients.map((recipient) => recipient.externalId);
  }

  async telegramBlocked(chatId: string) {
    const row = await this.database.client.authIdentity.findUnique({
      where: { provider_externalId: { provider: 'telegram', externalId: chatId } }, select: { blockedAt: true },
    });
    return !!row?.blockedAt;
  }

  operatorIdentity(userId: string, tx: Prisma.TransactionClient = this.database.client) {
    return tx.authIdentity.findFirst({ where: { userId, provider: 'telegram' }, select: { externalId: true, username: true } });
  }

  async onboardingDone(telegramId: number) {
    const identity = await this.database.client.authIdentity.findUnique({
      where: { provider_externalId: { provider: 'telegram', externalId: String(telegramId) } },
      select: { onboardingDone: true },
    });
    return identity?.onboardingDone ?? false;
  }

  async completeOnboarding(telegramId: number) {
    await this.ensureTelegramUser(telegramId);
    await this.database.client.authIdentity.updateMany({
      where: { provider: 'telegram', externalId: String(telegramId), onboardingDone: false },
      data: { onboardingDone: true },
    });
  }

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
