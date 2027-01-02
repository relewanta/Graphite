import { ConflictException, HttpException, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { createHmac, randomBytes } from 'node:crypto';
import { DatabaseService } from '../database.service.js';
import type { AccessOperation, Prisma } from '../generated/prisma/client.js';
import type { RemnawaveClient } from '../panel/remnawave.js';
import { PanelError } from '../panel/remnawave.js';
import type { WhiteAccess } from '../panel/white-access.js';
import { PanelTasks } from '../panel/panel-tasks.js';
import { lockUser } from '../users/users.service.js';

type Panel = Pick<RemnawaveClient, 'devices' | 'detachDevice' | 'resetDevices' | 'connectionAccount' | 'rotateConnection'>;
const dayMs = 86_400_000;
export const pendingRotation = { completedAt: null, step: { not: 'DETACH' } } satisfies Prisma.AccessOperationWhereInput;

function clientMetadata(value: string | null, hwid: string) {
  return value && !value.includes(hwid) && !/https?:\/\//i.test(value) ? value.slice(0, 160) : null;
}

export async function lockProfileDelivery(tx: Prisma.TransactionClient, subscriptionId: string, shared: boolean) {
  const key = `profile:${subscriptionId}`;
  if (shared) await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock_shared(hashtextextended(${key}::text, 0))`;
  else await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${key}::text, 0))`;
}

export class AccessOperations {
  private readonly logger = new Logger(AccessOperations.name);
  private readonly tasks: PanelTasks;

  constructor(
    private readonly database: DatabaseService,
    private readonly white: WhiteAccess,
    private readonly panel: Panel | null,
    private readonly deviceKey: string,
  ) {
    this.tasks = new PanelTasks(database);
  }

  private describe(operation: AccessOperation) {
    return {
      id: operation.id,
      kind: operation.step === 'DETACH' ? 'detach' as const : 'rotate' as const,
      status: operation.completedAt ? 'completed' as const : 'pending' as const,
    };
  }

  private deviceId(subscriptionId: string, hwid: string, attachedAt: Date) {
    return createHmac('sha256', this.deviceKey)
      .update(JSON.stringify([subscriptionId, hwid, attachedAt.toISOString()])).digest('base64url');
  }

  async list(userId: string) {
    const subscription = await this.database.client.subscription.findFirst({
      where: { userId, expiresAt: { gt: new Date() }, panelUserId: { not: null } },
      select: { id: true, panelUserId: true, confirmedDeviceLimit: true },
    });
    if (!subscription?.panelUserId) throw new NotFoundException();
    const devices = await this.readDevices(subscription.panelUserId);
    return {
      limit: subscription.confirmedDeviceLimit,
      devices: devices.map(({ hwid, createdAt, platform, osVersion, deviceModel, userAgent }) => ({
        id: this.deviceId(subscription.id, hwid, createdAt),
        platform: clientMetadata(platform, hwid), osVersion: clientMetadata(osVersion, hwid),
        model: clientMetadata(deviceModel, hwid), client: clientMetadata(userAgent, hwid),
      })),
    };
  }

  private async readDevices(id: bigint) {
    if (!this.panel) throw new ServiceUnavailableException();
    try {
      return await this.panel.devices(Number(id));
    } catch {
      throw new ServiceUnavailableException('Не удалось загрузить список устройств.');
    }
  }

  async status(userId: string, operationId?: string) {
    const selection = { subscription: { userId } };
    const operation = operationId
      ? await this.database.client.accessOperation.findFirst({ where: { ...selection, id: operationId } })
      : await this.database.client.accessOperation.findFirst({
        where: { ...selection, completedAt: null },
        orderBy: { createdAt: 'desc' },
      });
    if (operationId && !operation) throw new NotFoundException();
    return operation ? this.describe(operation) : null;
  }

  async start(userId: string, requestId: string, deviceId: string | null) {
    return this.database.client.$transaction(async (tx) => {
      await lockUser(tx, userId);
      const subscription = await tx.subscription.findUnique({ where: { userId } });
      if (!subscription) throw new NotFoundException();

      const previous = await tx.accessOperation.findUnique({ where: { id: requestId } });
      if (previous) {
        if (previous.subscriptionId !== subscription.id || previous.deviceId !== deviceId) throw new NotFoundException();
        return this.describe(previous);
      }

      const pending = await tx.accessOperation.findFirst({ where: { subscriptionId: subscription.id, completedAt: null } });
      if (pending) {
        if (deviceId !== null && pending.deviceId === deviceId) return this.describe(pending);
        throw new ConflictException({ message: 'Дождитесь завершения текущей операции.', operation: this.describe(pending) });
      }
      const now = new Date();
      if (!subscription.panelUserId || !subscription.publicToken || !subscription.expiresAt || subscription.expiresAt <= now) {
        throw new ConflictException('Операция доступна при действующей подписке.');
      }
      if (!this.panel) throw new ServiceUnavailableException();

      if (deviceId !== null) {
        const window = await tx.accessOperation.findMany({
          where: { subscriptionId: subscription.id, step: 'DETACH', createdAt: { gt: new Date(now.getTime() - dayMs) } },
          orderBy: { createdAt: 'asc' }, select: { createdAt: true },
        });
        if (window.length >= 3) {
          throw new HttpException({
            message: 'За последние 24 часа уже выполнены три запроса на отвязку.',
            retryAt: new Date(window[0].createdAt.getTime() + dayMs).toISOString(),
          }, 429);
        }
        const devices = await this.readDevices(subscription.panelUserId);
        const device = devices.find(({ hwid, createdAt }) => this.deviceId(subscription.id, hwid, createdAt) === deviceId);
        if (!device) throw new NotFoundException('Устройство уже отвязано. Обновите список.');
        return this.describe(await tx.accessOperation.create({ data: {
          id: requestId, subscriptionId: subscription.id, step: 'DETACH', deviceId,
          hwid: device.hwid, attachedAt: device.createdAt, createdAt: now, nextAttemptAt: now,
        } }));
      }

      const operation = await tx.accessOperation.create({ data: {
        id: requestId, subscriptionId: subscription.id, step: 'MAIN_REVOKE', createdAt: now, nextAttemptAt: now,
      } });
      await tx.subscription.update({ where: { id: subscription.id }, data: { publicToken: null } });
      return this.describe(operation);
    }, { timeout: 20_000 });
  }

  async processNext(now = new Date()): Promise<boolean> {
    const panel = this.panel;
    if (!panel) return false;
    const candidate = await this.database.client.accessOperation.findFirst({
      where: { completedAt: null, nextAttemptAt: { lte: now } },
      orderBy: { nextAttemptAt: 'asc' },
      select: { id: true, subscriptionId: true, subscription: { select: { userId: true } } },
    });
    if (!candidate) return false;
    return this.database.client.$transaction(async (tx) => {
      await lockProfileDelivery(tx, candidate.subscriptionId, false);
      await lockUser(tx, candidate.subscription.userId);
      const operation = await tx.accessOperation.findUniqueOrThrow({ where: { id: candidate.id } });
      if (operation.completedAt || operation.nextAttemptAt > now) return false;
      const subscription = await tx.subscription.findUniqueOrThrow({
        where: { id: operation.subscriptionId }, select: { id: true, panelUserId: true, subscriptionUrl: true },
      });
      const { id, panelUserId, subscriptionUrl } = subscription;
      const progress = { attempts: 0, nextAttemptAt: now };
      const finished = { ...progress, completedAt: now, hwid: null, attachedAt: null, whitePreviousUrl: null };
      let data: Prisma.AccessOperationUpdateInput;
      try {
        if (!panelUserId || !subscriptionUrl) throw new Error('Main account missing.');
        switch (operation.step) {
          case 'DETACH':
            if (!operation.hwid || !operation.attachedAt) throw new Error('Device missing.');
            await panel.detachDevice(Number(panelUserId), operation.hwid, operation.attachedAt);
            data = finished;
            break;
          case 'MAIN_REVOKE': {
            const identity = await this.tasks.accountIdentity(tx, id);
            const account = await panel.rotateConnection(identity, panelUserId, subscriptionUrl);
            await tx.subscription.update({ where: { id }, data: { subscriptionUrl: account.subscriptionUrl } });
            data = { ...progress, step: 'MAIN_RESET' };
            break;
          }
          case 'MAIN_RESET':
            await panel.resetDevices(Number(panelUserId));
            data = { ...progress, step: 'WHITE_LOOKUP' };
            break;
          case 'WHITE_LOOKUP': {
            const account = await this.white.connectionTarget(tx, id, panel);
            data = account
              ? { ...progress, step: 'WHITE_REVOKE', whiteUserId: BigInt(account.id), whitePreviousUrl: account.subscriptionUrl }
              : finished;
            break;
          }
          case 'WHITE_REVOKE':
            if (!operation.whiteUserId || !operation.whitePreviousUrl) throw new Error('White account missing.');
            await this.white.rotateConnection(tx, id, panel, operation.whiteUserId, operation.whitePreviousUrl);
            data = { ...progress, step: 'WHITE_RESET' };
            break;
          case 'WHITE_RESET':
            if (!operation.whiteUserId) throw new Error('White account missing.');
            await panel.resetDevices(Number(operation.whiteUserId));
            data = finished;
            break;
        }
      } catch (error) {
        const delay = Math.min(5_000 * 2 ** Math.min(operation.attempts, 6), 300_000);
        await tx.accessOperation.update({
          where: { id: operation.id },
          data: { attempts: { increment: 1 }, nextAttemptAt: new Date(now.getTime() + delay) },
        });
        const reason = error instanceof PanelError ? `panel HTTP ${error.status ?? 'unavailable'}` : 'unexpected error';
        this.logger.warn(`Access operation ${operation.id}, ${operation.step}: ${reason}`);
        return true;
      }
      if (data.completedAt && operation.step !== 'DETACH') {
        await tx.subscription.update({ where: { id }, data: { publicToken: randomBytes(32).toString('base64url') } });
      }
      await tx.accessOperation.update({ where: { id: operation.id }, data });
      return true;
    }, { timeout: 55_000 });
  }

  async stalled(overdue: Date) {
    return !!await this.database.client.accessOperation.findFirst({
      where: { completedAt: null, OR: [{ createdAt: { lte: overdue } }, { attempts: { gte: 5 } }] },
      select: { id: true },
    });
  }
}
