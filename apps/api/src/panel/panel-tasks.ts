import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../database.service.js';
import type { PanelTask, Prisma } from '../generated/prisma/client.js';
import { pendingRotation } from '../subscriptions/access-operations.js';

const TRIAL_DURATION_MS = 72 * 3_600_000;

function username(subscriptionId: string): string {
  return `gt_${subscriptionId.replaceAll('-', '')}`;
}

export type ClaimedTrial = PanelTask & { expiresAt: Date };

@Injectable()
export class PanelTasks {
  constructor(private readonly database: DatabaseService) {}

  async enqueue(
    tx: Prisma.TransactionClient,
    subscriptionId: string,
    telegramId: number,
    mainSquadUuid: string,
  ): Promise<void> {
    await tx.panelTask.create({
      data: {
        subscriptionId,
        username: username(subscriptionId),
        telegramId: BigInt(telegramId),
        mainSquadUuid,
      },
    });
  }

  async enqueuePaid(
    tx: Prisma.TransactionClient, subscriptionId: string, telegramId: number,
    mainSquadUuid: string, expiresAt: Date, now: Date,
  ): Promise<void> {
    const target = { mainSquadUuid, expiresAt, nextAttemptAt: now };
    await tx.panelTask.upsert({
      where: { subscriptionId },
      create: {
        subscriptionId, username: username(subscriptionId),
        telegramId: BigInt(telegramId), ...target,
      },
      update: { ...target, state: 'PENDING', attempts: 0 },
    });
  }

  async refreshPaid(tx: Prisma.TransactionClient, subscriptionId: string, now: Date): Promise<void> {
    await tx.panelTask.update({
      where: { subscriptionId },
      data: { state: 'PENDING', nextAttemptAt: now, attempts: 0 },
    });
  }

  accountIdentity(tx: Prisma.TransactionClient, subscriptionId: string) {
    return tx.panelTask.findUniqueOrThrow({ where: { subscriptionId }, select: { username: true, telegramId: true } });
  }

  async next(now: Date) {
    return this.database.client.panelTask.findFirst({
      where: { state: 'PENDING', nextAttemptAt: { lte: now }, subscription: { accessOperations: { none: pendingRotation } } },
      orderBy: [{ nextAttemptAt: 'asc' }, { id: 'asc' }],
      select: { id: true, expiresAt: true, subscriptionId: true },
    });
  }

  async stalled(overdue: Date) {
    return !!await this.database.client.panelTask.findFirst({
      where: { state: 'PENDING', OR: [{ nextAttemptAt: { lte: overdue } }, { attempts: { gte: 5 } }] },
      select: { id: true },
    });
  }

  async prepareTrialExpiry(tx: Prisma.TransactionClient, id: string, now: Date): Promise<void> {
    await tx.panelTask.updateMany({
      where: { id, state: 'PENDING', expiresAt: null },
      data: { expiresAt: new Date(now.getTime() + TRIAL_DURATION_MS) },
    });
  }

  async claim(tx: Prisma.TransactionClient, id: string, now: Date) {
    const task = await tx.panelTask.findFirst({
      where: { id, state: 'PENDING', nextAttemptAt: { lte: now } },
    });
    if (!task?.expiresAt) return null;
    const expiresAt = task.expiresAt;
    await tx.panelTask.update({
      where: { id },
      data: { attempts: { increment: 1 } },
    });
    return { ...task, expiresAt, attempts: task.attempts + 1 };
  }

  async finish(
    tx: Prisma.TransactionClient,
    task: ClaimedTrial,
    outcome: 'DONE' | 'FAILED' | Date,
  ): Promise<boolean> {
    const result = await tx.panelTask.updateMany({
      where: { id: task.id, state: 'PENDING', attempts: task.attempts },
      data: outcome instanceof Date ? { nextAttemptAt: outcome } : { state: outcome },
    });
    return result.count === 1;
  }
}
