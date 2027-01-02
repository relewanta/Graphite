import { Injectable } from '@nestjs/common';
import { GrammyError } from 'grammy';
import type { Api } from 'grammy';
import { DatabaseService } from '../database.service.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { TrialsService } from '../subscriptions/trials.service.js';
import { lockUser } from '../users/users.service.js';

const dayMs = 86_400_000;

export async function scheduleReminders(
  tx: Prisma.TransactionClient, subscriptionId: string, telegramId: bigint, expiresAt: Date, trial: boolean,
) {
  await tx.subscriptionReminder.updateMany({
    where: { subscriptionId, expiresAt: { not: expiresAt }, state: 'PENDING' },
    data: { state: 'SKIPPED' },
  });
  await tx.subscriptionReminder.createMany({
    data: (trial ? [1] : [3, 1]).map((days) => ({
      subscriptionId, telegramId, expiresAt, days,
      nextAttemptAt: new Date(expiresAt.getTime() - days * dayMs),
    })),
    skipDuplicates: true,
  });
}

@Injectable()
export class ReminderHistory {
  constructor(private readonly database: DatabaseService) {}

  sentTo(userId: string, telegramId: number) {
    return this.database.client.subscriptionReminder.findMany({
      where: { subscription: { userId }, telegramId: BigInt(telegramId), state: 'SENT' },
      orderBy: [{ expiresAt: 'desc' }, { days: 'asc' }],
      select: { days: true, expiresAt: true, sentAt: true },
    });
  }
}

export class SubscriptionReminders {
  constructor(
    private readonly database: DatabaseService,
    private readonly subscriptions: TrialsService,
    private readonly telegram: Pick<Api, 'sendMessage'>,
    private readonly miniappUrl: string,
  ) {}

  async stalled(overdue: Date) {
    return !!await this.database.client.subscriptionReminder.findFirst({
      where: { state: 'PENDING', nextAttemptAt: { lte: overdue } }, select: { subscriptionId: true },
    });
  }

  async processNext(now = new Date()): Promise<boolean> {
    const candidate = await this.database.client.subscriptionReminder.findFirst({
      where: { state: 'PENDING', nextAttemptAt: { lte: now } },
      orderBy: [{ nextAttemptAt: 'asc' }, { subscriptionId: 'asc' }],
      select: { subscriptionId: true, expiresAt: true, days: true, telegramId: true },
    });
    if (!candidate) return false;

    const { subscriptionId, expiresAt, days, telegramId } = candidate;
    const { userId } = await this.subscriptions.provisioningTarget(subscriptionId);
    const key = { subscriptionId, expiresAt, days };
    const where = { subscriptionId_expiresAt_days: key };
    const claimed = await this.database.client.$transaction(async (tx) => {
      await lockUser(tx, userId);
      const reminder = await tx.subscriptionReminder.findUniqueOrThrow({ where });
      if (reminder.state !== 'PENDING' || reminder.nextAttemptAt > now) return false;
      const active = await this.subscriptions.confirmedAccess(userId, now, tx);
      const blocked = await tx.subscriptionReminder.findFirst({ where: { subscriptionId, state: 'BLOCKED' } });
      // An ambiguous Telegram result is durable before dispatch, so a restart never resends it.
      const superseded = days === 3 && expiresAt.getTime() - dayMs <= now.getTime();
      const state = active?.expiresAt.getTime() === expiresAt.getTime() && !blocked && !superseded ? 'UNKNOWN' : 'SKIPPED';
      await tx.subscriptionReminder.update({ where, data: { state } });
      return state === 'UNKNOWN';
    });
    if (!claimed) return true;

    await this.database.client.$transaction(async (tx) => {
      await lockUser(tx, userId);
      const checkedAt = new Date(Math.max(now.getTime(), Date.now()));
      const active = await this.subscriptions.confirmedAccess(userId, checkedAt, tx);
      if (active?.expiresAt.getTime() !== expiresAt.getTime() ||
          (days === 3 && expiresAt.getTime() - dayMs <= checkedAt.getTime())) {
        await tx.subscriptionReminder.update({ where, data: { state: 'SKIPPED' } });
        return;
      }

      const text = expiresAt.getTime() - checkedAt.getTime() < dayMs
        ? 'До окончания подписки осталось меньше суток.'
        : days === 1 ? 'До окончания подписки остался 1 день.' : 'До окончания подписки осталось не больше 3 дней.';
      let data: Prisma.SubscriptionReminderUpdateInput = { state: 'SENT' };
      try {
        await this.telegram.sendMessage(String(telegramId), text, {
          reply_markup: { inline_keyboard: [[{ text: 'Открыть Graphite', web_app: { url: this.miniappUrl } }]] },
        });
        data.sentAt = new Date();
      } catch (error) {
        if (error instanceof GrammyError && error.error_code === 403) {
          data = { state: 'BLOCKED' };
        } else if (error instanceof GrammyError && error.error_code === 429) {
          const delay = (error.parameters.retry_after ?? 60) * 1_000;
          data = { state: 'PENDING', nextAttemptAt: new Date(checkedAt.getTime() + delay) };
        } else {
          console.warn(`Subscription reminder delivery uncertain for ${subscriptionId}.`);
          return;
        }
      }
      await tx.subscriptionReminder.update({ where, data });
    }, { timeout: 15_000 });
    return true;
  }
}
