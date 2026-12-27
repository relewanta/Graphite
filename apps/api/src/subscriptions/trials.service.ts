import { Injectable } from '@nestjs/common';
import type { TrialStatus } from '@graphite/shared';
import { DatabaseService } from '../database.service.js';
import { Prisma } from '../generated/prisma/client.js';
import type { Subscription } from '../generated/prisma/client.js';
import { PanelTasks } from '../panel/panel-tasks.js';
import type { PanelAccount } from '../panel/remnawave.js';

@Injectable()
export class TrialsService {
  constructor(private readonly database: DatabaseService, private readonly tasks: PanelTasks) {}

  async status(userId: string | undefined, now = new Date()): Promise<TrialStatus> {
    const trial = userId
      ? await this.database.client.subscription.findUnique({ where: { userId } })
      : null;
    return this.describe(trial, now);
  }

  async reserve(userId: string, telegramId: number, mainSquadUuid: string): Promise<TrialStatus> {
    const existing = await this.status(userId);
    if (existing.status !== 'available') {
      return existing;
    }

    try {
      await this.database.client.$transaction(async (tx) => {
        const subscription = await tx.subscription.create({ data: { userId } });
        await this.tasks.enqueue(tx, subscription.id, telegramId, mainSquadUuid);
      });
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')) {
        throw error;
      }
      const winner = await this.status(userId);
      if (winner.status === 'available') {
        throw error;
      }
      return winner;
    }
    return this.status(userId);
  }

  async confirm(
    tx: Prisma.TransactionClient,
    subscriptionId: string,
    expiresAt: Date,
    account: PanelAccount,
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
