import { randomUUID } from 'node:crypto';
import { NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { BillingOrder } from '@graphite/shared';
import { DatabaseService } from '../database.service.js';
import type { readBillingConfig } from '../env.js';
import type { BillingCallback, Order, OrderState, Payment, Prisma } from '../generated/prisma/client.js';
import { TrialsService } from '../subscriptions/trials.service.js';
import { lockUser } from '../users/users.service.js';
import { formatKopecks, LINK_LIFETIME_MS, PLAN_DAYS, PLAN_DEVICES } from './billing-values.js';
import { PlategaClient, PlategaError } from './platega.js';
import type { PaymentLink, PaymentStatus, Platega } from './platega.js';

export const BILLING = Symbol('BILLING');
export type BillingConfig = NonNullable<ReturnType<typeof readBillingConfig>>;
export const CHECK_FAILED = 'Не удалось проверить оплату. Счёт не изменён — попробуйте ещё раз';

const active: OrderState[] = ['CREATING', 'WAITING', 'CLOSING', 'UNKNOWN'];
const checkIntervalMs = 30_000;
const reviewIntervalMs = 300_000;
const terminalIntervalMs = 86_400_000;
const firstRequestGraceMs = 15_000;
type StoredOrder = Order & { payment: Payment | null };
type Action = 'recheck' | 'close';
type Outcome = { order: StoredOrder; unavailable?: boolean };

function matchesLink(order: Order, link: PaymentLink): boolean {
  return link.orderId === order.id && link.payload === order.id &&
    link.usageMode === 1 && link.paymentMode === 1 && link.paymentMethod === 2 &&
    link.currency === 'RUB' && link.minAmount === order.amountKopecks && link.maxAmount === order.amountKopecks &&
    link.expiresAt.getTime() === order.linkExpiresAt.getTime();
}

function describe(order: StoredOrder): BillingOrder {
  const pending = order.payment?.status === 'PENDING';
  const visible = order.state === 'WAITING' && !order.superseded && (!order.closeRequested || pending);
  return {
    id: order.id, state: order.state, amountKopecks: order.amountKopecks,
    url: visible && (pending || order.linkExpiresAt > new Date()) ? order.linkUrl : null,
    deadline: (pending ? order.paymentDeadline : order.linkExpiresAt)?.toISOString() ?? null,
    canCancel: visible && order.canCancel && !order.payment && order.linkExpiresAt > new Date(),
    transactionPending: pending,
  };
}

export class BillingService {
  constructor(
    private readonly database: DatabaseService,
    private readonly subscriptions: TrialsService,
    readonly config: BillingConfig,
    private readonly provider: Platega = new PlategaClient(config),
  ) {}

  async overview(userId: string | undefined) {
    const order = userId ? await this.database.client.order.findFirst({
      where: { userId, state: { in: [...active, 'REVIEW'] } },
      orderBy: [{ state: 'asc' }, { sequence: 'desc' }],
      include: { payment: true },
    }) : null;
    return { priceKopecks: this.config.priceKopecks, order: order ? describe(order) : null };
  }

  async start(userId: string, telegramId: number): Promise<BillingOrder> {
    const where = { userId, state: { in: active } };
    const existing = await this.database.client.order.findFirst({ where, include: { payment: true } });
    if (existing) return describe(existing);
    const { order, created } = await this.database.client.$transaction(async (tx) => {
      await lockUser(tx, userId);
      const current = await tx.order.findFirst({
        where, include: { payment: true },
      });
      if (current) return { order: current, created: false };

      const id = randomUUID();
      const linkExpiresAt = new Date(Date.now() + LINK_LIFETIME_MS);
      const amount = formatKopecks(this.config.priceKopecks);
      const requestBody = JSON.stringify({
        usageMode: 1, paymentMode: 1, paymentMethod: 2, currency: 'RUB',
        minAmount: amount, maxAmount: amount, orderId: id, payload: id,
        return: this.config.miniappUrl, failedUrl: this.config.miniappUrl, expiresAt: linkExpiresAt.toISOString(),
      });
      const order = await tx.order.create({
        data: {
          id, userId, telegramId: BigInt(telegramId), amountKopecks: this.config.priceKopecks,
          days: PLAN_DAYS, devices: PLAN_DEVICES, mainSquadUuid: this.config.mainSquadUuid, trafficBytes: 0n,
          idempotencyKey: randomUUID(), requestBody, linkExpiresAt,
        },
        include: { payment: true },
      });
      return { order, created: true };
    }, { timeout: 55_000 });
    return describe(created ? (await this.sync(order.id)).order : order);
  }

  async check(userId: string | undefined, id: string, action: Action): Promise<BillingOrder> {
    if (!userId || !await this.database.client.order.findFirst({ where: { id, userId } })) {
      throw new NotFoundException();
    }
    const result = await this.sync(id, action);
    if (result.unavailable) throw new ServiceUnavailableException(CHECK_FAILED);
    return describe(result.order);
  }

  async operate(id: string, action: Action): Promise<{ state: OrderState; unavailable: boolean }> {
    const result = await this.sync(id, action);
    return { state: result.order.state, unavailable: !!result.unavailable };
  }

  async processCallback(event: BillingCallback): Promise<void> {
    if (!event.orderId || !event.linkId) return;
    await this.sync(event.orderId, 'recheck', event);
  }

  async processDueOrder(now: Date): Promise<boolean> {
    const order = await this.database.client.order.findFirst({
      where: { nextCheckAt: { lte: now } },
      orderBy: [{ nextCheckAt: 'asc' }, { sequence: 'asc' }],
      select: { id: true },
    });
    if (!order) return false;
    await this.sync(order.id);
    return true;
  }

  private async sync(id: string, action: Action = 'recheck', event?: BillingCallback): Promise<Outcome> {
    const db = this.database.client;
    const identity = await db.order.findUnique({ where: { id }, select: { userId: true } });
    if (!identity) throw new NotFoundException();

    // Commit the first-attempt marker before making the external request. A restart
    // cannot mistake a lost response for a request that was never attempted.
    const now = new Date();
    const first = action === 'recheck' && !event && await db.$transaction(async (tx) => {
      await lockUser(tx, identity.userId);
      return (await tx.order.updateMany({
        where: { id, state: 'CREATING', createStartedAt: null, linkExpiresAt: { gt: now } },
        data: { createStartedAt: now, nextCheckAt: new Date(now.getTime() + firstRequestGraceMs) },
      })).count === 1;
    }, { timeout: 55_000 });

    return db.$transaction(async (tx) => {
      await lockUser(tx, identity.userId);
      const order = await tx.order.findUniqueOrThrow({ where: { id }, include: { payment: true } });
      if (event) {
        const queued = await tx.billingCallback.findUnique({ where: { key: event.key } });
        if (!queued?.nextCheckAt) return { order };
      }
      const result = await this.reconcile(tx, order, action, first, event);
      if (event) {
        const reported = event.body && typeof event.body === 'object' && 'status' in event.body
          ? event.body.status : null;
        const verified = result.order.payment?.status;
        const waitingForConfirmation = reported === 'CONFIRMED' && (verified === 'PENDING' || verified === 'CANCELED');
        const waitingForRefund = (reported === 'CHARGEBACKED' || reported === 'PARTIALLY_REFUNDED' || reported === 'DISPUTED') &&
          (verified === 'PENDING' || verified === 'CONFIRMED' || (reported === 'CHARGEBACKED' && verified === 'PARTIALLY_REFUNDED'));
        const retry = result.unavailable || waitingForConfirmation || waitingForRefund;
        await tx.billingCallback.update({
          where: { key: event.key },
          data: { nextCheckAt: retry ? new Date(Date.now() + checkIntervalMs) : null },
        });
      }
      return result;
    }, { timeout: 55_000 });
  }

  private async reconcile(
    tx: Prisma.TransactionClient, order: StoredOrder, action: Action, first: boolean, event?: BillingCallback,
  ): Promise<Outcome> {
    const now = new Date();
    const close = order.closeRequested || (action === 'close' && active.includes(order.state));
    if (close && !order.closeRequested) {
      order = await this.save(tx, order, {
        closeRequested: true, canCancel: false,
        state: order.state === 'WAITING' && !order.payment ? 'CLOSING' : order.state,
      });
    }
    let linkId = order.linkId ?? event?.linkId ?? null;
    try {
      if (!linkId) {
        if (order.state === 'CLOSED') return { order };
        if ((close || now >= order.linkExpiresAt) && !order.createStartedAt) {
          return { order: await this.save(tx, order, { state: 'CLOSED', nextCheckAt: null }) };
        }
        const age = order.createStartedAt ? now.getTime() - order.createStartedAt.getTime() : Infinity;
        if (close && first && age < firstRequestGraceMs) {
          return { order: await this.save(tx, order, { state: 'CLOSED', nextCheckAt: null }) };
        }
        if (!first && age < firstRequestGraceMs) return { order, unavailable: close };
        const beforeExpiry = now.getTime() + 5_000 < order.linkExpiresAt.getTime();
        const retryAllowed = age + 5_000 < this.config.retryWindowMs;
        if (order.createBlocked || (!first && !retryAllowed) || !beforeExpiry) {
          return this.uncertain(tx, order, 'Ответ о создании ссылки не получен. Нужна сверка с Platega.', now);
        }
        let created: PaymentLink;
        try {
          created = await this.provider.createLink(order.requestBody, order.idempotencyKey);
        } catch (error) {
          if (!(error instanceof PlategaError)) throw error;
          order = await this.save(tx, order, { createBlocked: !error.retryable });
          if (error.retryable && age + firstRequestGraceMs + 5_000 < this.config.retryWindowMs && !close) {
            return {
              order: await this.save(tx, order, { nextCheckAt: new Date(Date.now() + firstRequestGraceMs) }),
              unavailable: true,
            };
          }
          throw error;
        }
        if (!matchesLink(order, created)) throw new PlategaError('Параметры созданной ссылки расходятся с заказом', false, false, true);
        linkId = created.id;
        order = await this.save(tx, order, { linkId, linkUrl: created.url });
        if (created.active && !close && !created.consumedTransactionId && !created.transactionsCount) {
          return { order: await this.waitForPayment(tx, order, now, true) };
        }
      }

      if (event && event.linkId !== linkId) {
        return this.uncertain(tx, order, 'Callback ссылается на другую платёжную ссылку', now);
      }

      let link = await this.provider.getLink(linkId);
      let paymentId = await this.linkPayment(order, link, linkId);
      if (event && event.paymentId !== paymentId) {
        return this.uncertain(tx, order, 'Транзакция из callback не найдена у платёжной ссылки', now);
      }
      if (!order.linkId) order = await this.save(tx, order, { linkId, linkUrl: link.url });

      if (close && !paymentId && link.active) {
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            await this.provider.deactivate(linkId, link.revision);
          } catch (error) {
            if (!(error instanceof PlategaError) || !error.revisionConflict) throw error;
          }
          link = await this.provider.getLink(linkId);
          paymentId = await this.linkPayment(order, link, linkId);
          if (paymentId || !link.active) break;
        }
      }

      if (paymentId) {
        return await this.reconcilePayment(tx, order, paymentId, now, event);
      }
      if (!link.active) {
        return { order: await this.save(tx, order, { state: 'CLOSED', canCancel: false, nextCheckAt: null }) };
      }
      if (link.expiresAt <= now) {
        return this.uncertain(tx, order, 'Platega не подтвердила закрытие ссылки после истечения срока', now);
      }
      return { order: await this.waitForPayment(tx, order, now, !close) };
    } catch (error) {
      if (!(error instanceof PlategaError)) throw error;
      const expired = (order.paymentDeadline ?? order.linkExpiresAt) <= now;
      if (error.invalidData || !order.linkId || expired || !error.retryable) {
        return this.uncertain(tx, order, error.message, now);
      }
      return {
        order: await this.save(tx, order, { nextCheckAt: new Date(now.getTime() + checkIntervalMs) }),
        unavailable: true,
      };
    }
  }

  private async linkPayment(order: StoredOrder, link: PaymentLink, linkId: string): Promise<string | null> {
    if (link.id !== linkId || !matchesLink(order, link)) {
      throw new PlategaError('Параметры платёжной ссылки расходятся с заказом', false, false, true);
    }
    const items = await this.provider.transactions(linkId);
    const listed = items[0];
    const consumed = link.consumedTransactionId;
    const id = consumed ?? listed?.id ?? null;
    if (
      items.length > 1 || (link.transactionsCount ?? 0) > 1 ||
      (listed && (listed.paymentLinkId !== linkId || (consumed && consumed !== listed.id))) ||
      (!id && link.transactionsCount) || (order.payment && order.payment.id !== id)
    ) {
      throw new PlategaError('Данные о транзакции платёжной ссылки расходятся', false, false, true);
    }
    return id;
  }

  private async reconcilePayment(
    tx: Prisma.TransactionClient, order: StoredOrder, id: string, now: Date, event?: BillingCallback,
  ): Promise<Outcome> {
    const status = await this.provider.transaction(id);
    if (!this.matchesPayment(order, id, status)) {
      return this.uncertain(tx, order, 'ID, сумма, валюта, payload или метод оплаты расходятся с заказом', now);
    }
    const assigned = await tx.payment.findUnique({ where: { id } });
    if (assigned && assigned.orderId !== order.id) {
      return this.uncertain(tx, order, 'Транзакция уже привязана к другому заказу', now);
    }
    if (!assigned) {
      const inserted = await tx.payment.createMany({ data: { id, orderId: order.id, status: status.status }, skipDuplicates: true });
      if (!inserted.count) return this.uncertain(tx, order, 'Транзакция уже привязана к другому заказу', now);
    } else {
      await tx.payment.update({ where: { id }, data: { status: status.status } });
    }

    if (status.status === 'CHARGEBACKED' || status.status === 'PARTIALLY_REFUNDED' || status.status === 'DISPUTED') {
      const kind = await this.refundNoticeKind(tx, event, status.status);
      await this.notice(tx, order, kind, `Platega подтвердила статус ${status.status}`);
      if (order.appliedAt || status.status === 'CHARGEBACKED') {
        return { order: await this.save(tx, order, {
          state: order.appliedAt ? 'PAID' : 'CLOSED', canCancel: false,
          nextCheckAt: new Date(now.getTime() + terminalIntervalMs),
        }) };
      }
      return this.uncertain(tx, order, `Платёж до выдачи перешёл в ${status.status}`, now);
    }
    if (order.appliedAt) {
      if (status.status !== 'CONFIRMED') {
        await this.notice(tx, order, 'after_application', `Статус после выдачи изменился на ${status.status}`);
      }
      return { order: await this.save(tx, order, { nextCheckAt: new Date(now.getTime() + terminalIntervalMs) }) };
    }
    if (status.status === 'CONFIRMED') return this.apply(tx, order, now);
    if (status.status === 'CANCELED') {
      return { order: await this.save(tx, order, {
        state: 'CLOSED', canCancel: false, nextCheckAt: new Date(now.getTime() + terminalIntervalMs),
      }) };
    }
    if (status.status === 'PENDING') {
      const observed = status.remainingMs === null ? null : new Date(now.getTime() + status.remainingMs);
      const deadline = order.paymentDeadline && (!observed || order.paymentDeadline < observed)
        ? order.paymentDeadline : observed;
      order = await this.save(tx, order, { paymentDeadline: deadline, canCancel: false });
      if ((deadline ?? order.linkExpiresAt) <= now || !active.includes(order.state)) {
        return this.uncertain(tx, order, 'Транзакция остаётся PENDING, окончательный статус не подтверждён', now);
      }
      return { order: await this.waitForPayment(tx, order, now, false) };
    }
    return this.uncertain(tx, order, 'Platega вернула неизвестный статус транзакции', now);
  }

  private async refundNoticeKind(tx: Prisma.TransactionClient, event: BillingCallback | undefined, status: string) {
    const body = event?.body;
    if (!event || !body || typeof body !== 'object' || !('refundId' in body) ||
      typeof body.refundId !== 'string' || !('status' in body) || body.status !== status ||
      ('refundStatus' in body && body.refundStatus === 'Declined')) return status;

    // The first callback and the first poll share one notice for the same status.
    const previous = await tx.billingCallback.findFirst({
      where: {
        orderId: event.orderId, paymentId: event.paymentId, nextCheckAt: null, key: { not: event.key },
        AND: [
          { body: { path: ['status'], equals: status } },
          { body: { path: ['refundId'], string_contains: '-' } },
          { NOT: { body: { path: ['refundStatus'], equals: 'Declined' } } },
        ],
      },
      select: { key: true },
    });
    return previous ? `${status}:${body.refundId}` : status;
  }

  private matchesPayment(order: StoredOrder, id: string, payment: PaymentStatus): boolean {
    return payment.id === id && payment.payload === order.id && payment.paymentMethod === 'SBPQR' &&
      payment.amountKopecks === order.amountKopecks && payment.currency === 'RUB' &&
      (!order.payment || order.payment.id === id);
  }

  private async apply(tx: Prisma.TransactionClient, order: StoredOrder, now: Date): Promise<Outcome> {
    const newerPaid = await tx.order.findFirst({
      where: {
        userId: order.userId, sequence: { gt: order.sequence },
        OR: [{ appliedAt: { not: null } }, { payment: { status: 'CONFIRMED' } }],
      },
      select: { id: true },
    });
    if (order.superseded || newerPaid || order.days !== PLAN_DAYS ||
      order.devices !== PLAN_DEVICES || order.trafficBytes !== 0n ||
      order.mainSquadUuid !== this.config.mainSquadUuid) {
      await this.notice(tx, order, 'extra_payment', 'Оплата подтверждена, требуется ручной разбор');
      return { order: await this.save(tx, order, {
        state: active.includes(order.state) ? 'UNKNOWN' : 'REVIEW',
        canCancel: false, nextCheckAt: new Date(now.getTime() + reviewIntervalMs),
      }) };
    }

    const newer = await tx.order.findFirst({
      where: { userId: order.userId, sequence: { gt: order.sequence }, state: { in: active } },
      include: { payment: true },
    });
    if (newer?.createStartedAt) {
      if (!newer.linkId) return this.uncertain(tx, order, 'Исход создания более нового счёта неизвестен', now);
      let status: PaymentStatus | null = null;
      try {
        const link = await this.provider.getLink(newer.linkId);
        const id = await this.linkPayment(newer, link, newer.linkId);
        if (id) {
          status = await this.provider.transaction(id);
          if (!this.matchesPayment(newer, id, status)) {
            return this.uncertain(tx, order, 'Данные более нового платежа расходятся', now);
          }
        }
      } catch (error) {
        if (!(error instanceof PlategaError)) throw error;
        return this.uncertain(tx, order, 'Не удалось проверить более новый счёт', now);
      }
      if (status && !['PENDING', 'CANCELED'].includes(status.status)) {
        return this.uncertain(tx, order, 'Более новый платёж уже оплачен или требует разбора', now);
      }
    }

    const appliedAt = new Date();
    await this.subscriptions.applyPayment(
      tx, order.userId, Number(order.telegramId), order.mainSquadUuid, appliedAt, order.days,
    );
    if (newer && newer.amountKopecks === order.amountKopecks && newer.days === order.days &&
      newer.devices === order.devices && newer.trafficBytes === order.trafficBytes &&
      newer.mainSquadUuid === order.mainSquadUuid) {
      await this.save(tx, newer, {
        superseded: true, closeRequested: true, canCancel: false, state: 'CLOSING', nextCheckAt: appliedAt,
      });
    }
    return { order: await this.save(tx, order, {
      state: 'PAID', appliedAt, canCancel: false, nextCheckAt: new Date(appliedAt.getTime() + terminalIntervalMs),
    }) };
  }

  private waitForPayment(tx: Prisma.TransactionClient, order: StoredOrder, now: Date, canCancel: boolean) {
    const closing = order.closeRequested && !order.payment;
    return this.save(tx, order, {
      state: closing ? 'CLOSING' : 'WAITING', canCancel: canCancel && !closing,
      nextCheckAt: new Date(now.getTime() + checkIntervalMs),
    });
  }

  private async uncertain(tx: Prisma.TransactionClient, order: StoredOrder, reason: string, now: Date): Promise<Outcome> {
    await this.notice(tx, order, 'review', reason);
    if (active.includes(order.state) && !order.superseded) {
      await this.notice(tx, order, 'user_review', 'Статус оплаты уточняется. Проверка продолжится автоматически.', true);
    }
    const state = active.includes(order.state) ? 'UNKNOWN' : order.state;
    return {
      order: await this.save(tx, order, {
        state, canCancel: false, nextCheckAt: new Date(now.getTime() + reviewIntervalMs),
      }),
      unavailable: true,
    };
  }

  private async notice(tx: Prisma.TransactionClient, order: StoredOrder, kind: string, text: string, user = false) {
    await tx.billingNotice.createMany({
      data: {
        orderId: order.id, kind, telegramId: user ? order.telegramId : BigInt(this.config.adminTelegramId),
        text: `${text}\nЗаказ ${order.id}`,
      },
      skipDuplicates: true,
    });
  }

  private save(tx: Prisma.TransactionClient, order: Order, data: Prisma.OrderUpdateInput) {
    return tx.order.update({ where: { id: order.id }, data, include: { payment: true } });
  }
}
