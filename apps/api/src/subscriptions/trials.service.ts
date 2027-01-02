import { ConflictException, Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { AccessStatus, TrialStatus } from '@graphite/shared';
import { PLAN_DEVICES } from '../billing/billing-values.js';
import { DatabaseService } from '../database.service.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { Subscription } from '../generated/prisma/client.js';
import { lockUser } from '../users/users.service.js';
import { scheduleReminders } from '../notifications/subscription-reminders.js';
import { WhiteAccess } from '../panel/white-access.js';
import { PanelTasks } from '../panel/panel-tasks.js';
import type { PanelAccount } from '../panel/remnawave.js';
import { TRIAL_DEVICE_LIMIT } from '../panel/remnawave.js';
import { pendingRotation } from './access-operations.js';

export function paidExpiry(now: Date, previous: Date | null, days: number): Date {
  return new Date(Math.max(now.getTime(), previous?.getTime() ?? 0) + days * 86_400_000);
}

export function accessGrantExpiry(now: Date, confirmed: Date | null, paid: Date | null, manual: Date | null, days: number) {
  const latest = new Date(Math.max(confirmed?.getTime() ?? 0, paid?.getTime() ?? 0, manual?.getTime() ?? 0));
  return paidExpiry(now, latest, days);
}

export const gigabytesToBytes = (gigabytes: number) => BigInt(gigabytes) * 1_073_741_824n;
export const subscriptionPath = '/api/vpn/sub/';

@Injectable()
export class TrialsService {
  private readonly white: WhiteAccess;

  constructor(private readonly database: DatabaseService, private readonly tasks: PanelTasks) {
    this.white = new WhiteAccess(database);
  }

  async status(userId: string | undefined, origin: string, now = new Date()): Promise<TrialStatus> {
    const trial = userId
      ? await this.database.client.subscription.findUnique({ where: { userId } })
      : null;
    return this.describe(trial, origin, now);
  }

  async reserve(userId: string, telegramId: number, mainSquadUuid: string, origin: string): Promise<TrialStatus> {
    await this.database.client.$transaction(async (tx) => {
      await lockUser(tx, userId);
      if (await tx.subscription.findUnique({ where: { userId } })) return;
      const subscription = await tx.subscription.create({ data: { userId, deviceLimit: TRIAL_DEVICE_LIMIT } });
      await this.tasks.enqueue(tx, subscription.id, telegramId, mainSquadUuid);
    });
    return this.status(userId, origin);
  }

  async access(userId: string | undefined, origin: string, now = new Date()): Promise<AccessStatus> {
    const subscription = userId
      ? await this.database.client.subscription.findUnique({
        where: { userId },
        include: { accessOperations: { where: pendingRotation, select: { id: true } } },
      })
      : null;
    if (subscription?.accessOperations.length) return { status: 'rotating' };
    const status = this.describe(subscription, origin, now);
    if ((subscription?.paidUntil || subscription?.manualUntil) && subscription.state === 'PENDING' && status.status !== 'issued') {
      return { status: 'updating' };
    }
    return { ...status, ...(subscription?.paidUntil && subscription.confirmedDeviceLimit >= PLAN_DEVICES ? { paid: true } : {}) };
  }

  async subscriptionSource(token: string, now: Date, tx: Prisma.TransactionClient = this.database.client) {
    const row = await tx.subscription.findUnique({
      where: { publicToken: token },
      select: { id: true, userId: true, expiresAt: true, subscriptionUrl: true },
    });
    if (!row?.subscriptionUrl || !row.expiresAt || row.expiresAt <= now) return null;
    return { ...row, subscriptionUrl: row.subscriptionUrl, expiresAt: row.expiresAt };
  }

  async rotationPending(subscriptionId: string, tx: Prisma.TransactionClient) {
    return !!await tx.accessOperation.findFirst({
      where: { subscriptionId, ...pendingRotation }, select: { id: true },
    });
  }

  confirmedAccess(userId: string, now: Date, tx: Prisma.TransactionClient = this.database.client) {
    return tx.subscription.findFirst({
      where: { userId, expiresAt: { gt: now }, panelUserId: { not: null } },
      select: { id: true, expiresAt: true, confirmedDeviceLimit: true, confirmedResetRevision: true },
    }).then((active) => active?.expiresAt ? { ...active, expiresAt: active.expiresAt } : null);
  }

  async activeAccessUsers(now: Date) {
    const active = await this.database.client.subscription.findMany({
      where: { expiresAt: { gt: now }, panelUserId: { not: null } }, select: { userId: true },
    });
    return active.map(({ userId }) => userId);
  }

  subscriptionId(tx: Prisma.TransactionClient, userId: string) {
    return tx.subscription.findUnique({ where: { userId }, select: { id: true } });
  }

  async activePaidSubscriptionId(tx: Prisma.TransactionClient, userId: string, now: Date) {
    return (await tx.subscription.findFirst({
      where: { userId, panelUserId: { not: null }, paidUntil: { gt: now }, expiresAt: { gt: now },
        confirmedDeviceLimit: { gte: PLAN_DEVICES } }, select: { id: true },
    }))?.id;
  }

  provisioningTarget(subscriptionId: string, tx: Prisma.TransactionClient = this.database.client) {
    return tx.subscription.findUniqueOrThrow({
      where: { id: subscriptionId },
      select: {
        userId: true, paidUntil: true, manualUntil: true, panelUserId: true, expiresAt: true,
        deviceLimit: true, deviceResetRevision: true, confirmedResetRevision: true,
      },
    });
  }

  async deviceTerms(userId: string | undefined, now: Date, tx: Prisma.TransactionClient = this.database.client) {
    const subscription = userId ? await tx.subscription.findUnique({
      where: { userId },
      include: { deviceChanges: { orderBy: { effectiveAt: 'asc' } } },
    }) : null;
    const changes = subscription?.deviceChanges ?? [];
    const due = changes.filter((change) => change.effectiveAt <= now).at(-1);
    const scheduled = changes.find((change) => change.effectiveAt > now);
    const limit = due?.deviceLimit ?? subscription?.deviceLimit ?? 3;
    const nextLimit = changes.at(-1)?.deviceLimit ?? limit;
    const toRemove = subscription?.devicesToRemove ?? 0;
    const paidUntil = subscription?.paidUntil ?? null;
    const activePaid = !!(paidUntil && paidUntil > now && subscription?.state === 'ISSUED' &&
      subscription.panelUserId && subscription.expiresAt && subscription.expiresAt > now);
    return {
      limit, nextLimit, toRemove, paidUntil, activePaid, subscriptionId: subscription?.id,
      reductionVersion: subscription?.reductionVersion ?? 0,
      scheduled: scheduled ? { limit: scheduled.deviceLimit, startsAt: scheduled.effectiveAt } : null,
      resetRevision: subscription?.deviceResetRevision ?? 0,
      updating: !!subscription && (limit !== subscription.confirmedDeviceLimit ||
        subscription.deviceResetRevision !== subscription.confirmedResetRevision),
    };
  }

  async setReduction(userId: string, limit: number | null, now: Date) {
    await this.database.client.$transaction(async (tx) => {
      await lockUser(tx, userId);
      const terms = await this.deviceTerms(userId, now, tx);
      if (!terms.paidUntil || (limit !== null && limit >= terms.nextLimit)) {
        throw new ConflictException('Выберите лимит меньше текущего лимита продления.');
      }
      const toRemove = limit === null ? 0 : terms.nextLimit - limit;
      if (toRemove === terms.toRemove) return;
      await tx.subscription.update({
        where: { userId }, data: { devicesToRemove: toRemove, reductionVersion: { increment: 1 } },
      });
    });
  }

  async scheduleReduction(tx: Prisma.TransactionClient, userId: string, limit: number, now: Date) {
    const subscription = await tx.subscription.update({
      where: { userId }, data: { devicesToRemove: 0, reductionVersion: { increment: 1 } },
    });
    const effectiveAt = new Date(Math.max(now.getTime(), subscription.paidUntil?.getTime() ?? 0));
    await tx.deviceChange.create({ data: { subscriptionId: subscription.id, deviceLimit: limit, effectiveAt } });
  }

  async advanceDeviceChanges(now: Date) {
    const due = await this.database.client.deviceChange.findFirst({
      where: { effectiveAt: { lte: now } },
      orderBy: { effectiveAt: 'asc' },
      select: { subscription: { select: { userId: true } } },
    });
    if (!due) return;
    await this.database.client.$transaction(async (tx) => {
      await lockUser(tx, due.subscription.userId);
      await this.applyDueDeviceChanges(tx, due.subscription.userId, now);
    });
  }

  async applyDueDeviceChanges(tx: Prisma.TransactionClient, userId: string, now: Date) {
    const subscription = await tx.subscription.findUnique({
      where: { userId },
      include: { deviceChanges: { where: { effectiveAt: { lte: now } }, orderBy: { effectiveAt: 'desc' }, take: 1 } },
    });
    const due = subscription?.deviceChanges[0];
    if (!subscription || !due) return;
    await tx.deviceChange.deleteMany({ where: { subscriptionId: subscription.id, effectiveAt: { lte: now } } });
    if (due.deviceLimit === subscription.deviceLimit) return;
    await tx.subscription.update({ where: { userId }, data: {
      deviceLimit: due.deviceLimit,
      deviceResetRevision: { increment: Number(due.deviceLimit < subscription.deviceLimit) },
    } });
    await this.tasks.refreshPaid(tx, subscription.id, now);
  }

  async addDevices(tx: Prisma.TransactionClient, userId: string, quantity: number, now: Date) {
    const subscription = await tx.subscription.update({
      where: { userId }, data: { deviceLimit: { increment: quantity } },
    });
    // Purchased slots also belong to periods that are already paid for.
    await tx.deviceChange.updateMany({
      where: { subscriptionId: subscription.id }, data: { deviceLimit: { increment: quantity } },
    });
    await this.tasks.refreshPaid(tx, subscription.id, now);
  }

  async grantDays(tx: Prisma.TransactionClient, userId: string, telegramId: number, squad: string, now: Date, days: number) {
    const current = await tx.subscription.findUnique({ where: { userId } });
    if (!current?.panelUserId) throw new ConflictException('Сначала пользователь должен получить доступ.');
    const expiry = accessGrantExpiry(now, current.expiresAt, current.paidUntil, current.manualUntil, days);
    await tx.subscription.update({
      where: { userId },
      data: current.paidUntil ? { paidUntil: expiry, state: 'PENDING' } : { manualUntil: expiry, state: 'PENDING' },
    });
    await this.tasks.enqueuePaid(tx, current.id, telegramId, squad, expiry, now);
    return { previous: current.paidUntil ?? current.manualUntil ?? current.expiresAt, target: expiry };
  }

  async operatorAccess(userId: string, now: Date) {
    const access = await this.database.client.subscription.findUnique({
      where: { userId },
      select: { id: true, state: true, expiresAt: true, paidUntil: true, manualUntil: true, panelUserId: true, confirmedDeviceLimit: true },
    });
    if (!access) return null;
    const { id, panelUserId, ...status } = access;
    return {
      id, ...status, issued: panelUserId !== null,
      active: panelUserId !== null && !!access.expiresAt && access.expiresAt > now,
    };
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
    const paidUntil = accessGrantExpiry(now, existing?.expiresAt ?? null, existing?.paidUntil ?? null,
      existing?.manualUntil ?? null, days);
    const subscription = await tx.subscription.upsert({
      where: { userId },
      create: { userId, paidUntil },
      update: { paidUntil, state: 'PENDING', ...(existing && !existing.paidUntil && existing.deviceLimit < PLAN_DEVICES
        ? { deviceLimit: PLAN_DEVICES } : {}) },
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
    devices = { limit: trial ? TRIAL_DEVICE_LIMIT : PLAN_DEVICES, resetRevision: 0 },
  ): Promise<void> {
    await tx.subscription.updateMany({
      where: { id: subscriptionId, publicToken: null, accessOperations: { none: pendingRotation } }, data: { publicToken: randomBytes(32).toString('base64url') },
    });
    await tx.subscription.update({
      where: { id: subscriptionId },
      data: {
        state: 'ISSUED',
        expiresAt,
        panelUserId: BigInt(account.id),
        subscriptionUrl: account.subscriptionUrl,
        confirmedDeviceLimit: devices.limit,
        confirmedResetRevision: devices.resetRevision,
      },
    });
    await this.white.confirmSubscription(tx, subscriptionId, telegramId, trial, now);
    await scheduleReminders(tx, subscriptionId, telegramId, expiresAt, trial);
  }

  async fail(tx: Prisma.TransactionClient, subscriptionId: string): Promise<void> {
    await tx.subscription.update({ where: { id: subscriptionId }, data: { state: 'FAILED' } });
  }

  private describe(trial: Subscription | null, origin: string, now: Date): TrialStatus {
    if (!trial) {
      return { status: 'available', deviceLimit: TRIAL_DEVICE_LIMIT };
    }
    if (trial.state === 'FAILED') {
      return { status: 'failed' };
    }
    if (trial.state === 'PENDING' && (!trial.expiresAt || !trial.publicToken || trial.expiresAt <= now)) {
      return { status: 'pending' };
    }
    if (!trial.expiresAt || !trial.publicToken) return { status: 'pending' };
    const expiresAt = trial.expiresAt.toISOString();
    return trial.expiresAt <= now
      ? { status: 'expired', expiresAt }
      : { status: 'issued', expiresAt, subscriptionUrl: `${origin}${subscriptionPath}${trial.publicToken}` };
  }
}
