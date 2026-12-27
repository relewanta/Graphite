import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../database.service.js';
import type { PanelTask, Prisma } from '../generated/prisma/client.js';

const TRIAL_DURATION_MS = 72 * 3_600_000;
const LEASE_MS = 60_000;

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
        username: `gt_${subscriptionId.replaceAll('-', '')}`,
        telegramId: BigInt(telegramId),
        mainSquadUuid,
      },
    });
  }

  async claim(now: Date): Promise<ClaimedTrial | null> {
    const task = await this.database.client.panelTask.findFirst({
      where: { state: 'PENDING', nextAttemptAt: { lte: now } },
      orderBy: [{ nextAttemptAt: 'asc' }, { id: 'asc' }],
    });
    if (!task) {
      return null;
    }

    const expiresAt = task.expiresAt ?? new Date(now.getTime() + TRIAL_DURATION_MS);
    const nextAttemptAt = new Date(now.getTime() + LEASE_MS);
    const result = await this.database.client.panelTask.updateMany({
      where: { id: task.id, state: 'PENDING', attempts: task.attempts, nextAttemptAt: { lte: now } },
      data: { expiresAt, nextAttemptAt, attempts: { increment: 1 } },
    });
    return result.count === 1
      ? { ...task, expiresAt, nextAttemptAt, attempts: task.attempts + 1 }
      : null;
  }

  async finish(
    tx: Prisma.TransactionClient,
    task: ClaimedTrial,
    outcome: 'DONE' | 'FAILED' | Date,
  ): Promise<boolean> {
    // A worker whose lease was reclaimed cannot overwrite a newer attempt.
    const result = await tx.panelTask.updateMany({
      where: { id: task.id, state: 'PENDING', attempts: task.attempts },
      data: outcome instanceof Date ? { nextAttemptAt: outcome } : { state: outcome },
    });
    return result.count === 1;
  }
}
