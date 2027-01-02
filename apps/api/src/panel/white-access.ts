import { Logger } from '@nestjs/common';
import type { WhiteQuota, WhiteStatus } from '@graphite/shared';
import { queueAdminNotification } from '../admin/telegram-worker.js';
import { DatabaseService } from '../database.service.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { TrialsService } from '../subscriptions/trials.service.js';
import { lockUser } from '../users/users.service.js';
import { PanelError } from './remnawave.js';
import type { WhitePanel } from './remnawave.js';

const trialBytes = 1_073_741_824n;
const maxLimitBytes = BigInt(Number.MAX_SAFE_INTEGER);
const quotaCacheMs = 30_000;

function username(subscriptionId: string): string {
  return `gw_${subscriptionId.replaceAll('-', '')}`;
}

export class WhiteAccess {
  private readonly logger = new Logger(WhiteAccess.name);
  private readonly quotas = new Map<string, { until: number; value: Promise<WhiteQuota | null> }>();

  constructor(
    private readonly database: DatabaseService,
    private readonly panel?: WhitePanel,
    private readonly squadUuid?: string,
  ) {}

  async confirmSubscription(
    tx: Prisma.TransactionClient, subscriptionId: string, telegramId: bigint, trial: boolean, now: Date,
  ) {
    if (trial) {
      await tx.whiteAccess.createMany({
        data: { subscriptionId, telegramId, trialGranted: true, targetBytes: trialBytes, nextAttemptAt: now },
        skipDuplicates: true,
      });
      await tx.whiteAccess.updateMany({
        where: { subscriptionId, trialGranted: false },
        data: { trialGranted: true, targetBytes: { increment: trialBytes } },
      });
    }
    await tx.whiteAccess.updateMany({
      where: { subscriptionId },
      data: { nextAttemptAt: now, attempts: 0 },
    });
  }

  async addPackage(
    tx: Prisma.TransactionClient, subscriptionId: string, telegramId: bigint, bytes: bigint, now: Date,
  ): Promise<boolean> {
    const current = await tx.whiteAccess.findUnique({ where: { subscriptionId }, select: { targetBytes: true, trialGranted: true } });
    if (bytes <= 0n || (current?.targetBytes ?? 0n) + bytes > maxLimitBytes - (current?.trialGranted ? 0n : trialBytes)) {
      return false;
    }
    const queue = { nextAttemptAt: now, attempts: 0 };
    await tx.whiteAccess.upsert({
      where: { subscriptionId },
      create: { subscriptionId, telegramId, targetBytes: bytes, ...queue },
      update: { targetBytes: { increment: bytes }, ...queue },
    });
    return true;
  }

  async grantGigabytes(tx: Prisma.TransactionClient, subscriptionId: string, telegramId: bigint, bytes: bigint, now: Date) {
    const previous = await tx.whiteAccess.findUnique({ where: { subscriptionId }, select: { targetBytes: true } });
    if (!await this.addPackage(tx, subscriptionId, telegramId, bytes, now)) return null;
    const before = previous?.targetBytes ?? 0n;
    return { previous: before.toString(), target: (before + bytes).toString() };
  }

  async lastConfirmation(subscriptionId: string) {
    const row = await this.database.client.whiteAccess.findUnique({
      where: { subscriptionId }, select: { issuedAt: true },
    });
    return row?.issuedAt ?? null;
  }

  async stalled(overdue: Date) {
    return !!await this.database.client.whiteAccess.findFirst({
      where: { nextAttemptAt: { not: null }, OR: [{ nextAttemptAt: { lte: overdue } }, { attempts: { gte: 5 } }] },
      select: { subscriptionId: true },
    });
  }

  async fulfillment(subscriptionId: string, tx: Prisma.TransactionClient) {
    return tx.whiteAccess.findUnique({
      where: { subscriptionId }, select: { expiresAt: true, issuedAt: true, deviceLimit: true, deviceResetRevision: true },
    });
  }

  async operatorQuota(subscriptionId: string, now: Date) {
    const row = await this.database.client.whiteAccess.findUnique({
      where: { subscriptionId },
      select: { targetBytes: true, deviceLimit: true, panelUserId: true, nextAttemptAt: true },
    });
    if (!row) return null;
    return {
      targetBytes: row.targetBytes.toString(), deviceLimit: row.panelUserId ? row.deviceLimit : null,
      pending: row.nextAttemptAt !== null, quota: await this.quota(subscriptionId, now),
    };
  }

  async devicesPending(subscriptionId: string, limit: number, resetRevision: number): Promise<boolean> {
    const row = await this.database.client.whiteAccess.findUnique({
      where: { subscriptionId }, select: { panelUserId: true, deviceLimit: true, deviceResetRevision: true },
    });
    return !!row?.panelUserId && (row.deviceLimit !== limit || row.deviceResetRevision !== resetRevision);
  }

  async status(subscriptionId: string, now: Date): Promise<WhiteStatus> {
    const row = await this.database.client.whiteAccess.findUnique({ where: { subscriptionId } });
    if (!row) return { status: 'unissued' };
    return {
      status: row.nextAttemptAt ? 'updating' : 'issued',
      ...(row.subscriptionUrl && row.expiresAt && row.expiresAt > now
        ? { revision: row.revision }
        : {}),
    };
  }

  async profileSource(access: { id: string; expiresAt: Date; confirmedDeviceLimit: number; confirmedResetRevision: number }) {
    const row = await this.database.client.whiteAccess.findUnique({ where: { subscriptionId: access.id } });
    if (!row?.issuedAt) return null;
    if (!this.panel || !this.squadUuid || !row.subscriptionUrl || !row.panelUserId || row.expiresAt?.getTime() !== access.expiresAt.getTime() ||
        row.deviceLimit !== access.confirmedDeviceLimit || row.deviceResetRevision !== access.confirmedResetRevision) {
      throw new Error('Белый аккаунт не синхронизирован с основным.');
    }
    const identity = { username: username(access.id), telegramId: row.telegramId };
    const quota = await this.panel.whiteTraffic(identity, row.panelUserId, {
      ...identity, panelUserId: row.panelUserId, squadUuid: this.squadUuid, expiresAt: access.expiresAt,
      limitBytes: row.targetBytes, deviceLimit: access.confirmedDeviceLimit,
    });
    return { url: row.subscriptionUrl, remainingBytes: Math.max(0, quota.limitBytes - quota.usedBytes) };
  }

  async observeProfileDelivery(subscriptionId: string, problem?: string) {
    const threshold = 3;
    if (!problem) {
      await this.database.client.whiteAccess.updateMany({
        where: { subscriptionId, deliveryFailures: { gt: 0 } }, data: { deliveryFailures: 0 },
      });
      return;
    }
    await this.database.client.$transaction(async (tx) => {
      const [row] = await tx.whiteAccess.updateManyAndReturn({
        where: { subscriptionId, deliveryFailures: { lt: threshold } },
        data: { deliveryFailures: { increment: 1 } }, select: { deliveryFailures: true, telegramId: true },
      });
      if (row?.deliveryFailures === threshold) {
        await queueAdminNotification(tx,
          `Graphite: единая подписка трижды вернула 503 из-за белого доступа.\nTelegram ID: ${row.telegramId}\n${problem}`);
      }
    });
  }

  async quota(subscriptionId: string, now: Date): Promise<WhiteQuota | null> {
    if (!this.panel) return null;
    const row = await this.database.client.whiteAccess.findUnique({ where: { subscriptionId } });
    if (!row?.panelUserId || !row.expiresAt || row.expiresAt <= now) return null;

    const key = `${subscriptionId}:${row.revision}`;
    const cached = this.quotas.get(key);
    if (cached && cached.until > now.getTime()) return cached.value;
    if (this.quotas.size >= 1_000) {
      const oldest = this.quotas.keys().next().value;
      if (oldest !== undefined) this.quotas.delete(oldest);
    }
    const entry = {
      until: now.getTime() + quotaCacheMs,
      value: this.panel.whiteTraffic({ username: username(subscriptionId), telegramId: row.telegramId }, row.panelUserId)
        .then(({ limitBytes, usedBytes }) => ({ limitBytes, remainingBytes: Math.max(0, limitBytes - usedBytes) }))
        .catch(() => {
          entry.until = now.getTime() + 5_000;
          return null;
        }),
    };
    this.quotas.set(key, entry);
    return entry.value;
  }

  async processNext(
    subscriptions: TrialsService,
    reportFailure?: (tx: Prisma.TransactionClient, userId: string, issuedAt: Date | null) => Promise<void>,
    now = new Date(),
  ): Promise<boolean> {
    const { panel, squadUuid } = this;
    if (!panel || !squadUuid) return false;
    const candidate = await this.database.client.whiteAccess.findFirst({
      where: { nextAttemptAt: { lte: now } },
      orderBy: [{ nextAttemptAt: 'asc' }, { subscriptionId: 'asc' }],
      select: { subscriptionId: true },
    });
    if (!candidate) return false;

    const { userId } = await subscriptions.provisioningTarget(candidate.subscriptionId);
    return this.database.client.$transaction(async (tx) => {
      await lockUser(tx, userId);
      const task = await tx.whiteAccess.findUniqueOrThrow({ where: candidate });
      if (!task.nextAttemptAt || task.nextAttemptAt > now) return false;
      const active = await subscriptions.confirmedAccess(userId, now, tx);
      if (!active) {
        await tx.whiteAccess.update({ where: candidate, data: { nextAttemptAt: null } });
        return true;
      }

      let account;
      try {
        account = await panel.provisionWhite({
          username: username(task.subscriptionId), telegramId: task.telegramId, panelUserId: task.panelUserId,
          squadUuid, expiresAt: active.expiresAt, limitBytes: task.targetBytes,
          ...(active.confirmedDeviceLimit !== 3 ? { deviceLimit: active.confirmedDeviceLimit } : {}),
        });
        if (task.panelUserId !== null && task.deviceResetRevision < active.confirmedResetRevision) {
          if (!panel.resetDevices) throw new Error('Remnawave device reset is unavailable.');
          await panel.resetDevices(account.id);
        }
      } catch (error) {
        const delay = Math.min(5_000 * 2 ** Math.min(task.attempts, 6), 300_000);
        await tx.whiteAccess.update({
          where: candidate, data: { attempts: { increment: 1 }, nextAttemptAt: new Date(now.getTime() + delay) },
        });
        if (task.attempts >= 2 || (error instanceof PanelError && !error.retryable)) {
          await reportFailure?.(tx, userId, task.issuedAt);
        }
        this.logger.warn(`White access ${task.subscriptionId}: ${error instanceof PanelError ? error.message : 'Unexpected panel error.'}`);
        return true;
      }

      await tx.whiteAccess.update({
        where: candidate,
        data: {
          panelUserId: BigInt(account.id), subscriptionUrl: account.subscriptionUrl, expiresAt: active.expiresAt,
          deviceLimit: active.confirmedDeviceLimit, deviceResetRevision: active.confirmedResetRevision,
          issuedAt: now, revision: { increment: 1 }, nextAttemptAt: null, attempts: 0,
        },
      });
      return true;
    }, { timeout: 55_000 });
  }
}
