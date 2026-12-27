import { Injectable } from '@nestjs/common';
import type { AccessStatus, TrialStatus } from '@graphite/shared';
import { DatabaseService } from '../database.service.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { Subscription } from '../generated/prisma/client.js';
import { lockUser } from '../users/users.service.js';
import { scheduleReminders } from '../notifications/subscription-reminders.js';
import { WhiteAccess } from '../panel/white-access.js';
import { PanelTasks } from '../panel/panel-tasks.js';
import type { PanelAccount } from '../panel/remnawave.js';

export function paidExpiry(now: Date, previous: Date | null, days: number): Date {
  return new Date(Math.max(now.getTime(), previous?.getTime() ?? 0) + days * 86_400_000);
}

@Injectable()
export class TrialsService {
  private readonly white: WhiteAccess;

  constructor(private readonly database: DatabaseService, private readonly tasks: PanelTasks) {
    this.white = new WhiteAccess(database);
  }

  async status(userId: string | undefined, now = new Date()): Promise<TrialStatus> {
    const trial = userId
      ? await this.database.client.subscription.findUnique({ where: { userId } })
      : null;
    return this.describe(trial, now);
  }

  async reserve(userId: string, telegramId: number, mainSquadUuid: string): Promise<TrialStatus> {
    await this.database.client.$transaction(async (tx) => {
      await lockUser(tx, userId);
      if (await tx.subscription.findUnique({ where: { userId } })) return;
      const subscription = await tx.subscription.create({ data: { userId } });
      await this.tasks.enqueue(tx, subscription.id, telegramId, mainSquadUuid);
    });
    return this.status(userId);
  }

  async access(userId: string | undefined, now = new Date()): Promise<AccessStatus> {
    const subscription = userId
      ? await this.database.client.subscription.findUnique({ where: { userId } })
      : null;
    if (subscription?.paidUntil && subscription.state === 'PENDING') {
      return { status: 'updating' };
    }
    return { ...this.describe(subscription, now), ...(subscription?.paidUntil ? { paid: true } : {}) };
  }

  confirmedAccess(userId: string, now: Date, tx: Prisma.TransactionClient = this.database.client) {
    return tx.subscription.findFirst({
      where: { userId, expiresAt: { gt: now }, panelUserId: { not: null } },
      select: { id: true, expiresAt: true },
    }).then((active) => active?.expiresAt ? { id: active.id, expiresAt: active.expiresAt } : null);
  }

  subscriptionId(tx: Prisma.TransactionClient, userId: string) {
    return tx.subscription.findUnique({ where: { userId }, select: { id: true } });
  }

  provisioningTarget(subscriptionId: string, tx: Prisma.TransactionClient = this.database.client) {
    return tx.subscription.findUniqueOrThrow({
      where: { id: subscriptionId },
      select: { userId: true, paidUntil: true, panelUserId: true, expiresAt: true },
    });
  }

  async applyPayment(
    tx: Prisma.TransactionClient,
    userId: string,
    telegramId: number,
    mainSquadUuid: string,
    now: Date,
    days: number,
  ): Promise<Date> {
    const existing = await tx.subscription.findUnique({ where: { userId } });
    const paidUntil = paidExpiry(now, existing?.paidUntil ?? existing?.expiresAt ?? null, days);
    const subscription = await tx.subscription.upsert({
      where: { userId },
      create: { userId, paidUntil },
      update: { paidUntil, state: 'PENDING' },
    });
    await this.tasks.enqueuePaid(tx, subscription.id, telegramId, mainSquadUuid, paidUntil, now);
    return paidUntil;
  }

  async confirm(
    tx: Prisma.TransactionClient,
    subscriptionId: string,
    expiresAt: Date,
    account: PanelAccount,
    telegramId: bigint,
    trial: boolean,
    now: Date,
  ): Promise<void> {
    await tx.subscription.update({
      where: { id: subscriptionId },
      data: {
        state: 'ISSUED',
        expiresAt,
        panelUserId: BigInt(account.id),
        subscriptionUrl: account.subscriptionUrl,
      },
    });
    await this.white.confirmSubscription(tx, subscriptionId, telegramId, trial, now);
    await scheduleReminders(tx, subscriptionId, telegramId, expiresAt, trial);
  }

  async fail(tx: Prisma.TransactionClient, subscriptionId: string): Promise<void> {
    await tx.subscription.update({ where: { id: subscriptionId }, data: { state: 'FAILED' } });
  }

  private describe(trial: Subscription | null, now: Date): TrialStatus {
    if (!trial) {
      return { status: 'available' };
    }
    if (trial.state === 'FAILED') {
      return { status: 'failed' };
    }
    if (trial.state === 'PENDING') {
      return { status: 'pending' };
    }
    if (!trial.expiresAt || !trial.subscriptionUrl) {
      throw new Error('Issued trial is missing its expiration or subscription URL.');
    }
    const expiresAt = trial.expiresAt.toISOString();
    return trial.expiresAt <= now
      ? { status: 'expired', expiresAt }
      : { status: 'issued', expiresAt, subscriptionUrl: trial.subscriptionUrl };
  }
}
