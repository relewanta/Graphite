import { GrammyError } from 'grammy';
import type { Api } from 'grammy';
import { DatabaseService } from '../database.service.js';
import { BillingService } from './billing.service.js';

export async function billingQueueStalled(database: DatabaseService, overdue: Date) {
  const queues = await Promise.all([
    database.client.billingCallback.findFirst({ where: { nextCheckAt: { lte: overdue } }, select: { key: true } }),
    database.client.order.findFirst({ where: { nextCheckAt: { lte: overdue } }, select: { id: true } }),
    database.client.billingNotice.findFirst({ where: { nextAttemptAt: { lte: overdue } }, select: { orderId: true } }),
  ]);
  return queues.some(Boolean);
}

export class BillingWorker {
  constructor(
    private readonly database: DatabaseService,
    private readonly billing: BillingService,
  ) {}

  async process(now = new Date()): Promise<boolean> {
    const event = await this.database.client.billingCallback.findFirst({
      where: { nextCheckAt: { lte: now } },
      orderBy: { nextCheckAt: 'asc' },
    });
    if (event) await this.billing.processCallback(event);
    const order = await this.billing.processDueOrder(now);
    return !!event || order;
  }
}

export class BillingNoticeSender {
  constructor(private readonly database: DatabaseService, private readonly telegram: Pick<Api, 'sendMessage'>) {}

  async process(now = new Date()): Promise<boolean> {
    const candidate = await this.database.client.billingNotice.findFirst({
      where: { nextAttemptAt: { lte: now } },
      orderBy: [{ nextAttemptAt: 'asc' }, { orderId: 'asc' }, { kind: 'asc' }],
      select: { orderId: true, kind: true },
    });
    if (!candidate) return false;

    return this.database.client.$transaction(async (tx) => {
      const key = `${candidate.orderId}:${candidate.kind}`;
      const [lock] = await tx.$queryRaw<{ acquired: boolean }[]>`
        SELECT pg_try_advisory_xact_lock(hashtextextended(${key}::text, 1)) AS acquired
      `;
      if (!lock?.acquired) return false;
      const where = { orderId_kind: candidate };
      const notice = await tx.billingNotice.findUnique({ where });
      if (!notice?.nextAttemptAt || notice.nextAttemptAt > now) return false;

      let nextAttemptAt: Date | null = null;
      try {
        await this.telegram.sendMessage(String(notice.telegramId), notice.text);
      } catch (error) {
        console.warn(`Billing notification delivery failed for order ${notice.orderId}.`);
        if (!(error instanceof GrammyError) || error.error_code === 429 || error.error_code >= 500) {
          const delay = error instanceof GrammyError ? (error.parameters.retry_after ?? 0) * 1_000 : 0;
          nextAttemptAt = new Date(now.getTime() + Math.max(300_000, delay));
        }
      }
      await tx.billingNotice.update({ where, data: { nextAttemptAt } });
      return true;
    }, { timeout: 15_000 });
  }
}
