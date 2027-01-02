import { randomUUID } from 'node:crypto';
import { ConflictException, HttpException, HttpStatus, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { BillingOrder, BillingResult, ProfileHistory } from '@graphite/shared';
import { DatabaseService } from '../database.service.js';
import type { readBillingConfig } from '../env.js';
import type { BillingCallback, Order, OrderKind, OrderState, Payment, Prisma } from '../generated/prisma/client.js';
import { WhiteAccess } from '../panel/white-access.js';
import { TrialsService } from '../subscriptions/trials.service.js';
import { lockUser } from '../users/users.service.js';
import {
  daysForPayment, deviceFulfillment, devicePurchasePrice, formatKopecks,
  LINK_LIFETIME_MS, MAX_DEVICES, PLAN_DAYS, PLAN_DEVICES, renewalPrice,
} from './billing-values.js';
import { PlategaClient, PlategaError } from './platega.js';
import type { PaymentLink, PaymentStatus, Platega } from './platega.js';

export const BILLING = Symbol('BILLING');
export type BillingConfig = NonNullable<ReturnType<typeof readBillingConfig>>;
export const CHECK_FAILED = 'Не удалось проверить оплату. Счёт не изменён — попробуйте ещё раз';

const checkIntervalMs = 30_000;
const maxBackoffMs = 3_600_000;
const firstRequestGraceMs = 15_000;
const orderWindowMs = 3_600_000;
const hourlyLimit = 5;
type StoredOrder = Order & { payment: Payment | null };
type AccessOrder = Pick<Order, 'userId' | 'kind' | 'deviceTermEndsAt' | 'accessExpiresAt'>;
export type OperatorAction = 'recheck' | 'close';
type Outcome = { order: StoredOrder; unavailable?: boolean };

function backoff(attempts: number): number {
  return Math.min(checkIntervalMs * 2 ** Math.min(attempts, 7), maxBackoffMs);
}

function matchesLink(order: Order, link: PaymentLink): boolean {
  return link.orderId === order.id && link.payload === order.id &&
    link.usageMode === 1 && link.paymentMode === 1 && link.paymentMethod === 2 &&
    link.currency === 'RUB' && link.minAmount === order.amountKopecks && link.maxAmount === order.amountKopecks &&
    link.expiresAt.getTime() === order.linkExpiresAt.getTime();
}

function describe(order: StoredOrder): BillingOrder {
  const open = !order.hiddenAt && order.linkExpiresAt > new Date();
  return {
    id: order.id, state: order.state, amountKopecks: order.amountKopecks,
    kind: order.kind,
    ...(order.kind === 'TRAFFIC_PACKAGE' ? { trafficBytes: Number(order.trafficBytes) } : {}),
    url: open && order.state === 'WAITING' ? order.linkUrl : null,
    deadline: order.linkExpiresAt.toISOString(),
    canCancel: open,
    transactionPending: order.payment?.status === 'PENDING',
  };
}

export class BillingService {
  private readonly white: WhiteAccess;

  constructor(
    private readonly database: DatabaseService,
    private readonly subscriptions: TrialsService,
    readonly config: BillingConfig,
    private readonly provider: Platega = new PlategaClient(config),
  ) {
    this.white = new WhiteAccess(database);
  }

  async overview(userId: string | undefined) {
    const now = new Date();
    const order = userId ? await this.database.client.order.findFirst({
      where: { userId }, orderBy: { sequence: 'desc' },
      include: { payment: true },
    }) : null;
    const [visible, terms] = await Promise.all([
      order && !order.hiddenAt && order.linkExpiresAt > now ? this.present(order) : null,
      this.subscriptions.deviceTerms(userId, now),
    ]);
    const renewalDevices = Math.max(PLAN_DEVICES, terms.nextLimit - terms.toRemove);
    const { devicePriceKopecks } = this.config;
    const remainingMs = terms.paidUntil ? terms.paidUntil.getTime() - now.getTime() : 0;
    const offers = terms.activePaid
      ? Array.from({ length: MAX_DEVICES - terms.limit }, (_, index) => {
        const quantity = index + 1;
        return {
          quantity,
          amountKopecks: devicePurchasePrice(devicePriceKopecks, quantity, remainingMs),
          renewalKopecks: this.renewalPrice(renewalDevices + quantity),
        };
      }).filter(({ amountKopecks }) => amountKopecks <= 2_147_483_647)
      : [];
    const updating = remainingMs > 0 && terms.updating;
    return {
      priceKopecks: this.renewalPrice(renewalDevices), order: visible?.canCancel ? visible : null,
      result: order ? await this.result(order, now, this.issuedCheck(terms)) : null,
      devices: {
        limit: terms.limit, renewalDevices, offers,
        nextLimit: terms.nextLimit, canReduce: terms.paidUntil !== null && terms.nextLimit > PLAN_DEVICES,
        requestedLimit: terms.toRemove ? renewalDevices : null,
        scheduled: terms.scheduled ? { limit: terms.scheduled.limit, startsAt: terms.scheduled.startsAt.toISOString() } : null,
        updating,
      },
    };
  }

  async history(userId: string): Promise<ProfileHistory['payments']> {
    const now = new Date();
    const [orders, terms] = await Promise.all([
      this.database.client.order.findMany({
        where: { userId, OR: [{ presentedAt: { not: null } }, { payment: { isNot: null } }, { appliedAt: { not: null } }] },
        orderBy: { sequence: 'desc' },
        include: { payment: true },
      }),
      this.subscriptions.deviceTerms(userId, now),
    ]);
    const issued = this.issuedCheck(terms);
    return Promise.all(orders.map(async (order) => {
      const paymentStatus = order.payment?.status;
      return {
        ...await this.result(order, now, issued),
        createdAt: order.createdAt.toISOString(),
        refund: paymentStatus === 'PARTIALLY_REFUNDED' ? 'partial' as const
          : paymentStatus === 'CHARGEBACKED' ? 'chargeback' as const : null,
      };
    }));
  }

  private async result(order: StoredOrder, now: Date, issued: (order: StoredOrder) => Promise<boolean>): Promise<BillingResult> {
    const { id, kind, state, amountKopecks, trafficBytes } = describe(order);
    const paymentConfirmed = !!order.appliedAt || order.payment?.status === 'CONFIRMED';
    let fulfillment: BillingResult['fulfillment'] = null;
    if (paymentConfirmed) {
      fulfillment = !order.appliedAt ? 'review' : await issued(order) ? 'issued' : 'pending';
    }
    return { id, kind, state, amountKopecks, trafficBytes, paymentConfirmed, fulfillment,
      expired: order.linkExpiresAt <= (order.hiddenAt ?? now),
    };
  }

  private issuedCheck(terms: Awaited<ReturnType<TrialsService['deviceTerms']>>) {
    const { subscriptionId } = terms;
    const db = this.database.client;
    let main: ReturnType<TrialsService['provisioningTarget']> | undefined;
    let white: ReturnType<WhiteAccess['fulfillment']> | undefined;

    return async (order: StoredOrder) => {
      if (!subscriptionId || !order.appliedAt) return false;
      if (order.kind === 'TRAFFIC_PACKAGE') {
        const access = await (white ??= this.white.fulfillment(subscriptionId, db));
        return !!access?.issuedAt && access.issuedAt > order.appliedAt;
      }
      if (order.kind === 'DEVICE_ADDON' && order.deviceTermEndsAt && order.deviceTermEndsAt > order.appliedAt && terms.updating) {
        return false;
      }
      if (!order.accessExpiresAt) return true;
      const [mainAccess, whiteAccess] = await Promise.all([
        main ??= this.subscriptions.provisioningTarget(subscriptionId),
        this.config.whitePackages ? white ??= this.white.fulfillment(subscriptionId, db) : null,
      ]);
      return !!mainAccess.expiresAt && mainAccess.expiresAt >= order.accessExpiresAt &&
        (!whiteAccess || (!!whiteAccess.expiresAt && whiteAccess.expiresAt >= order.accessExpiresAt));
    };
  }

  async start(
    userId: string, telegramId: number, replaces?: string, kind: OrderKind = 'SUBSCRIPTION', quantity?: number, packageBytes?: number,
  ): Promise<BillingOrder> {
    const { order, created } = await this.database.client.$transaction(async (tx) => {
      await lockUser(tx, userId);
      const replaced = replaces
        ? await tx.order.findFirst({ where: { id: replaces, userId }, select: {
          kind: true, devices: true, trafficBytes: true, amountKopecks: true,
        } })
        : null;
      if (replaces && !replaced) throw new NotFoundException();
      const orderKind = replaced?.kind ?? kind;
      const now = new Date();
      const current = await tx.order.findFirst({ where: { userId, hiddenAt: null }, include: { payment: true } });
      if (current && current.linkExpiresAt > now && current.id !== replaces) return { order: current, created: false };

      let trafficBytes = 0n;
      let amountKopecks = this.config.priceKopecks;
      if (orderKind === 'TRAFFIC_PACKAGE') {
        const packages = this.config.whitePackages;
        if (!packages?.length) throw new NotFoundException();
        if (replaced) {
          trafficBytes = replaced.trafficBytes;
          amountKopecks = replaced.amountKopecks;
        } else {
          const offer = packageBytes === undefined ? packages[0] : packages.find(({ bytes }) => bytes === packageBytes);
          if (!offer) throw new NotFoundException('Пакет трафика недоступен.');
          trafficBytes = BigInt(offer.bytes);
          amountKopecks = offer.priceKopecks;
        }
        if (!await this.subscriptions.confirmedAccess(userId, now, tx)) {
          throw new ConflictException('Для покупки трафика нужна активная подписка.');
        }
      }

      const terms = await this.subscriptions.deviceTerms(userId, now, tx);
      let devices = PLAN_DEVICES;
      let days = 0;
      let deviceTermEndsAt: Date | null = null;
      let reductionVersion: number | null = null;
      if (orderKind === 'DEVICE_ADDON') {
        devices = replaced?.devices ?? quantity ?? 0;
        if (!terms.activePaid || !terms.paidUntil || !Number.isInteger(devices)
            || devices < 1 || devices > MAX_DEVICES - terms.limit) {
          throw new ConflictException('Для докупки нужна активная платная подписка. Всего можно подключить до 10 устройств.');
        }
        deviceTermEndsAt = terms.paidUntil;
        amountKopecks = devicePurchasePrice(this.config.devicePriceKopecks, devices, deviceTermEndsAt.getTime() - now.getTime());
        if (amountKopecks > 2_147_483_647) throw new ConflictException('Сумма превышает лимит счёта.');
      }
      if (orderKind === 'SUBSCRIPTION') {
        devices = Math.max(PLAN_DEVICES, terms.nextLimit - terms.toRemove);
        days = PLAN_DAYS;
        amountKopecks = this.renewalPrice(devices);
        reductionVersion = terms.toRemove ? terms.reductionVersion : null;
      }

      const count = await tx.order.count({ where: { userId, createdAt: { gt: new Date(now.getTime() - orderWindowMs) } } });
      if (count >= hourlyLimit) {
        throw new HttpException('За последний час уже создано пять счетов. Попробуйте позже.', HttpStatus.TOO_MANY_REQUESTS);
      }
      if (current) await this.hide(tx, current, now);

      const id = randomUUID();
      const linkExpiresAt = new Date(now.getTime() + LINK_LIFETIME_MS);
      const amount = formatKopecks(amountKopecks);
      const requestBody = JSON.stringify({
        usageMode: 1, paymentMode: 1, paymentMethod: 2, currency: 'RUB',
        minAmount: amount, maxAmount: amount, orderId: id, payload: id,
        return: this.config.miniappUrl, failedUrl: this.config.miniappUrl, expiresAt: linkExpiresAt.toISOString(),
      });
      const order = await tx.order.create({
        data: {
          id, userId, telegramId: BigInt(telegramId), amountKopecks, kind: orderKind,
          days, devices, mainSquadUuid: this.config.mainSquadUuid,
          deviceBaseline: orderKind === 'SUBSCRIPTION' ? terms.limit : null, deviceTermEndsAt, reductionVersion,
          trafficBytes,
          idempotencyKey: randomUUID(), requestBody, linkExpiresAt, createdAt: now, nextCheckAt: now,
        },
        include: { payment: true },
      });
      return { order, created: true };
    }, { timeout: 55_000 });
    return this.present(created ? (await this.sync(order.id)).order : order);
  }

  async check(userId: string | undefined, id: string): Promise<BillingOrder> {
    if (!userId || !await this.database.client.order.findFirst({ where: { id, userId } })) {
      throw new NotFoundException();
    }
    const result = await this.sync(id);
    if (result.unavailable) throw new ServiceUnavailableException(CHECK_FAILED);
    return this.present(result.order);
  }

  async cancel(userId: string | undefined, id: string): Promise<BillingOrder> {
    if (!userId) throw new NotFoundException();
    return this.database.client.$transaction(async (tx) => {
      await lockUser(tx, userId);
      const order = await tx.order.findFirst({ where: { id, userId }, include: { payment: true } });
      if (!order) throw new NotFoundException();
      return describe(await this.hide(tx, order, new Date()));
    }, { timeout: 55_000 });
  }

  private async present(order: StoredOrder): Promise<BillingOrder> {
    const result = describe(order);
    if (result.url) {
      // Record exposure before returning any payable URL, even if the response is lost.
      const presented = await this.database.client.order.updateMany({
        where: { id: order.id, hiddenAt: null, state: 'WAITING', linkExpiresAt: { gt: new Date() } },
        data: { presentedAt: order.presentedAt ?? new Date() },
      });
      if (!presented.count) return { ...result, url: null, canCancel: false };
    }
    return result;
  }

  private hide(tx: Prisma.TransactionClient, order: StoredOrder, now: Date) {
    return order.hiddenAt ? order : this.save(tx, order, { hiddenAt: now, nextCheckAt: now });
  }

  async operate(id: string, action: OperatorAction): Promise<{ state: OrderState; unavailable: boolean }> {
    const result = await this.sync(id, action);
    return { state: result.order.state, unavailable: !!result.unavailable };
  }

  async operateAs(id: string, action: OperatorAction, actor: string) {
    try {
      const result = await this.sync(id, action, undefined, undefined, actor);
      return { state: result.order.state, unavailable: !!result.unavailable };
    } catch (error) {
      await this.database.client.billingAudit.create({ data: { orderId: id, action, actor, result: 'ERROR' } });
      throw error;
    }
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
    await this.sync(order.id, 'recheck', undefined, now);
    return true;
  }

  async reportOverdueAccess(now: Date) {
    const overdue = new Date(now.getTime() - 600_000);
    const scopes: Prisma.OrderWhereInput[] = [{ OR: [
      { accessExpiresAt: { gt: now } }, { kind: 'DEVICE_ADDON', deviceTermEndsAt: { gt: now } },
    ] }];
    if (this.config.whitePackages) {
      const activeUsers = await this.subscriptions.activeAccessUsers(now);
      for (let offset = 0; offset < activeUsers.length; offset += 500) {
        scopes.push({ kind: 'TRAFFIC_PACKAGE', userId: { in: activeUsers.slice(offset, offset + 500) } });
      }
    }
    for (const scope of scopes) await this.reportOverdueOrders(now, overdue, scope);
  }

  private async reportOverdueOrders(now: Date, overdue: Date, scope: Prisma.OrderWhereInput) {
    const candidates = await this.database.client.order.findMany({
      where: {
        ...scope,
        appliedAt: { lte: overdue }, payment: { status: 'CONFIRMED' }, notices: { none: { kind: 'access_unissued' } },
      },
      select: { id: true, userId: true, kind: true, deviceTermEndsAt: true, accessExpiresAt: true, appliedAt: true },
    });
    for (const candidate of candidates) {
      if (!candidate.appliedAt || !await this.overdueIssue(this.database.client, candidate, candidate.appliedAt, now)) continue;
      await this.database.client.$transaction(async (tx) => {
        await lockUser(tx, candidate.userId);
        const order = await tx.order.findUnique({
          where: { id: candidate.id, payment: { status: 'CONFIRMED' }, notices: { none: { kind: 'access_unissued' } } },
        });
        if (!order?.appliedAt || order.appliedAt > overdue) return;
        const issue = await this.overdueIssue(tx, order, order.appliedAt, now);
        if (issue) await this.notice(tx, order, 'access_unissued', `Оплата подтверждена, ${issue}`);
      });
    }
  }

  private async overdueIssue(tx: Prisma.TransactionClient, order: AccessOrder, appliedAt: Date, now: Date) {
    const subscription = await this.subscriptions.subscriptionId(tx, order.userId);
    if (!subscription) return 'подписка не найдена';
    const access = await this.subscriptions.confirmedAccess(order.userId, now, tx);
    if (order.accessExpiresAt && order.accessExpiresAt > now && (!access || access.expiresAt < order.accessExpiresAt)) {
      return 'Remnawave пока не выдала основной доступ';
    }
    if (!access) return null;
    const white = this.config.whitePackages ? await this.white.fulfillment(subscription.id, tx) : null;
    if (order.kind === 'TRAFFIC_PACKAGE') {
      return !white?.issuedAt || white.issuedAt < appliedAt ? 'Remnawave пока не выдала пакет трафика' : null;
    }
    if (white && order.accessExpiresAt && order.accessExpiresAt > now &&
        (!white.expiresAt || white.expiresAt < order.accessExpiresAt)) {
      return 'Remnawave пока не подтвердила срок белого аккаунта';
    }
    if (order.kind !== 'DEVICE_ADDON' || !order.deviceTermEndsAt || order.deviceTermEndsAt <= appliedAt) return null;
    const newerAddOn = await tx.order.findFirst({
      where: { userId: order.userId, kind: 'DEVICE_ADDON', appliedAt: { gt: appliedAt } }, select: { id: true },
    });
    if (newerAddOn) return null;
    const terms = await this.subscriptions.deviceTerms(order.userId, now, tx);
    return terms.updating ? 'Remnawave пока не обновила основной лимит устройств' : null;
  }

  private async sync(id: string, action: OperatorAction = 'recheck', event?: BillingCallback, dueAt?: Date, actor?: string): Promise<Outcome> {
    const db = this.database.client;
    const identity = await db.order.findUnique({ where: { id }, select: { userId: true } });
    if (!identity) throw new NotFoundException();

    // Commit the first-attempt marker before making the external request. A restart
    // cannot mistake a lost response for a request that was never attempted.
    const now = new Date();
    const first = action === 'recheck' && !event && await db.$transaction(async (tx) => {
      await lockUser(tx, identity.userId);
      return (await tx.order.updateMany({
        where: { id, state: 'CREATING', hiddenAt: null, createStartedAt: null, linkExpiresAt: { gt: now } },
        data: { createStartedAt: now, nextCheckAt: new Date(now.getTime() + firstRequestGraceMs) },
      })).count === 1;
    }, { timeout: 55_000 });

    return db.$transaction(async (tx) => {
      await lockUser(tx, identity.userId);
      const order = await tx.order.findUniqueOrThrow({ where: { id }, include: { payment: true } });
      if (dueAt && !first && (!order.nextCheckAt || order.nextCheckAt > dueAt)) return { order };
      if (event) {
        const queued = await tx.billingCallback.findUnique({ where: { key: event.key } });
        if (!queued?.nextCheckAt || queued.attempts !== event.attempts) return { order };
      }
      const result = await this.reconcile(tx, order, action, first, event);
      if (actor) await tx.billingAudit.create({
        data: { orderId: id, action, actor, result: result.unavailable ? `${result.order.state}:UNAVAILABLE` : result.order.state },
      });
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
          data: {
            nextCheckAt: retry ? new Date(Date.now() + backoff(event.attempts)) : null,
            attempts: { increment: 1 },
          },
        });
      }
      return result;
    }, { timeout: 55_000 });
  }

  private async reconcile(
    tx: Prisma.TransactionClient, order: StoredOrder, action: OperatorAction, first: boolean, event?: BillingCallback,
  ): Promise<Outcome> {
    const now = new Date();
    const expired = order.linkExpiresAt <= now;
    if (action === 'close' || expired) order = await this.hide(tx, order, now);
    const close = order.hiddenAt !== null;
    let linkId = order.linkId ?? event?.linkId ?? null;
    let transactionSeen = !!(order.payment || event);
    try {
      if (!linkId) {
        if (order.state === 'CLOSED') return { order };
        if (close) {
          if (!order.createStartedAt || (expired && !order.presentedAt && !transactionSeen)) {
            return this.finish(tx, order, 'CLOSED', now);
          }
          return { order: await this.save(tx, order, { nextCheckAt: order.linkExpiresAt }), unavailable: true };
        }
        const age = order.createStartedAt ? now.getTime() - order.createStartedAt.getTime() : Infinity;
        if (!first && age < firstRequestGraceMs) return { order, unavailable: true };
        const beforeExpiry = now.getTime() + 5_000 < order.linkExpiresAt.getTime();
        const retryAllowed = age + 5_000 < this.config.retryWindowMs;
        if (order.createBlocked || (!first && !retryAllowed) || !beforeExpiry) {
          return this.uncertain(tx, order, now);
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
        await this.verifyLink(tx, order, created, created.id);
        linkId = created.id;
        order = await this.save(tx, order, { linkId, linkUrl: created.url });
        if (created.active && !close && !created.consumedTransactionId && !created.transactionsCount) {
          return { order: await this.schedule(tx, order, 'WAITING', now) };
        }
      }

      if (event && event.linkId !== linkId) {
        return this.uncertain(tx, order, now);
      }

      if (order.payment && (!event || event.paymentId === order.payment.id)) {
        // The binding was already verified. An expired link can disappear while its transaction still settles.
        return await this.reconcilePayment(tx, order, order.payment.id, now, event);
      }

      let link = await this.provider.getLink(linkId);
      transactionSeen ||= !!(link.consumedTransactionId || link.transactionsCount);
      let paymentId = await this.linkPayment(tx, order, link, linkId);
      transactionSeen ||= !!paymentId;
      if (event && event.paymentId !== paymentId) {
        return this.uncertain(tx, order, now);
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
          transactionSeen ||= !!(link.consumedTransactionId || link.transactionsCount);
          paymentId = await this.linkPayment(tx, order, link, linkId);
          transactionSeen ||= !!paymentId;
          if (paymentId || !link.active) break;
        }
      }

      if (paymentId) {
        return await this.reconcilePayment(tx, order, paymentId, now, event);
      }
      if (!link.active) return this.finish(tx, order, 'CLOSED', now);
      return { order: await this.schedule(tx, order, close ? 'CLOSING' : 'WAITING', now) };
    } catch (error) {
      if (!(error instanceof PlategaError)) throw error;
      if (expired && !order.presentedAt && !transactionSeen) return this.finish(tx, order, 'CLOSED', now);
      console.warn(`Billing order ${order.id}: ${error.message}`);
      return this.uncertain(tx, order, now);
    }
  }

  private async verifyLink(tx: Prisma.TransactionClient, order: StoredOrder, link: PaymentLink, linkId: string) {
    if (link.id === linkId && matchesLink(order, link)) return;
    if (link.id === linkId && link.orderId === order.id && link.payload === order.id &&
      (link.minAmount !== order.amountKopecks || link.maxAmount !== order.amountKopecks)) {
      await this.notice(tx, order, 'amount_mismatch', 'Сумма ссылки Platega расходится с заказом');
    }
    throw new PlategaError('Параметры платёжной ссылки расходятся с заказом', false, false, true);
  }

  private async linkPayment(tx: Prisma.TransactionClient, order: StoredOrder, link: PaymentLink, linkId: string) {
    await this.verifyLink(tx, order, link, linkId);
    const consumed = link.consumedTransactionId;
    const items = consumed ? [] : await this.provider.transactions(linkId);
    const listed = items[0];
    const id = consumed ?? listed?.id ?? order.payment?.id ?? null;
    if (
      items.length > 1 || (link.transactionsCount ?? 0) > 1 ||
      (listed && listed.paymentLinkId !== linkId) ||
      (!id && link.transactionsCount) || (order.payment && order.payment.id !== id)
    ) {
      throw new PlategaError('Данные о транзакции платёжной ссылки расходятся', false, false, true);
    }
    return id;
  }

  private async reconcilePayment(
    tx: Prisma.TransactionClient, order: StoredOrder, id: string, now: Date, event?: BillingCallback,
  ): Promise<Outcome> {
    const assigned = await tx.payment.findUnique({ where: { id } });
    if (assigned && assigned.orderId !== order.id) return this.uncertain(tx, order, now);
    if (!assigned) {
      const inserted = await tx.payment.createMany({ data: { id, orderId: order.id, status: 'UNKNOWN' }, skipDuplicates: true });
      if (!inserted.count) return this.uncertain(tx, order, now);
      order = { ...order, payment: { id, orderId: order.id, status: 'UNKNOWN' } };
    }
    const status = await this.provider.transaction(id);
    if (!this.matchesPayment(order, id, status)) {
      if (status.id === id && status.amountKopecks !== order.amountKopecks) {
        await this.notice(tx, order, 'amount_mismatch', 'Сумма платежа Platega расходится с заказом');
      } else if (status.id === id && status.status === 'CONFIRMED' && !order.appliedAt) {
        await this.notice(tx, order, 'access_unissued', 'Платёж подтверждён, реквизиты не позволяют выдать доступ');
      }
      return this.uncertain(tx, order, now);
    }
    await tx.payment.update({ where: { id }, data: { status: status.status } });

    if (status.status === 'CHARGEBACKED' || status.status === 'PARTIALLY_REFUNDED') {
      const kind = await this.refundNoticeKind(tx, event, status.status);
      await this.notice(tx, order, kind, `Platega подтвердила статус ${status.status}`);
      if (order.appliedAt || status.status === 'CHARGEBACKED') {
        return this.finish(tx, order, order.appliedAt ? 'PAID' : 'CLOSED', now);
      }
      return this.uncertain(tx, order, now);
    }
    if (order.appliedAt) return this.finish(tx, order, 'PAID', now);
    if (status.status === 'CONFIRMED') return this.apply(tx, order, now);
    if (status.status === 'CANCELED') return this.finish(tx, order, 'CLOSED', now);
    if (status.status === 'PENDING') return { order: await this.schedule(tx, order, 'WAITING', now) };
    return this.uncertain(tx, order, now);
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
    const appliedAt = new Date();
    if (order.kind === 'TRAFFIC_PACKAGE') {
      const subscription = await this.subscriptions.subscriptionId(tx, order.userId);
      if (subscription && order.days === 0 && order.devices === PLAN_DEVICES) {
        const previous = await this.white.fulfillment(subscription.id, tx);
        const queuedAt = previous?.issuedAt && previous.issuedAt > appliedAt ? previous.issuedAt : appliedAt;
        if (await this.white.addPackage(tx, subscription.id, order.telegramId, order.trafficBytes, queuedAt)) {
          return this.finish(tx, order, 'PAID', appliedAt, { appliedAt: queuedAt });
        }
      }
    }
    if (order.kind === 'DEVICE_ADDON' && order.days === 0 && order.trafficBytes === 0n && order.deviceTermEndsAt &&
        order.devices >= 1 && order.devices <= MAX_DEVICES - PLAN_DEVICES &&
        await this.subscriptions.subscriptionId(tx, order.userId)) {
      await this.subscriptions.applyDueDeviceChanges(tx, order.userId, appliedAt);
      const terms = await this.subscriptions.deviceTerms(order.userId, appliedAt, tx);
      const { added, remainder } = deviceFulfillment(
        order.devices, terms.limit, order.amountKopecks, order.deviceTermEndsAt > appliedAt,
      );
      if (added) await this.subscriptions.addDevices(tx, order.userId, added, appliedAt);
      const days = daysForPayment(remainder, this.renewalPrice(terms.limit + added));
      const accessExpiresAt = days ? await this.extend(tx, order, appliedAt, days) : undefined;
      return this.finish(tx, order, 'PAID', appliedAt, { appliedAt, accessExpiresAt });
    }
    if (order.kind === 'SUBSCRIPTION' && order.days === PLAN_DAYS && order.trafficBytes === 0n &&
        order.devices >= PLAN_DEVICES && order.devices <= MAX_DEVICES) {
      await this.subscriptions.applyDueDeviceChanges(tx, order.userId, appliedAt);
      const terms = await this.subscriptions.deviceTerms(order.userId, appliedAt, tx);
      const reduction = order.reductionVersion !== null && terms.toRemove > 0 &&
        terms.reductionVersion === order.reductionVersion;
      const expected = Math.max(PLAN_DEVICES, terms.nextLimit - (reduction ? terms.toRemove : 0));
      const match = (order.deviceBaseline ?? PLAN_DEVICES) === terms.limit && order.devices === expected &&
        (order.reductionVersion === null || reduction);
      if (match && reduction) await this.subscriptions.scheduleReduction(tx, order.userId, expected, appliedAt);
      const days = match ? PLAN_DAYS : daysForPayment(order.amountKopecks, this.renewalPrice(terms.limit));
      const accessExpiresAt = await this.extend(tx, order, appliedAt, days);
      if (match && reduction) await this.subscriptions.applyDueDeviceChanges(tx, order.userId, appliedAt);
      return this.finish(tx, order, 'PAID', appliedAt, { appliedAt, accessExpiresAt });
    }
    await this.notice(tx, order, 'access_unissued', 'Платёж подтверждён, условия заказа не позволяют выдать доступ');
    return this.finish(tx, order, 'REVIEW', now);
  }

  private renewalPrice(devices: number) {
    return renewalPrice(this.config.priceKopecks, this.config.devicePriceKopecks, devices);
  }

  private extend(tx: Prisma.TransactionClient, order: StoredOrder, appliedAt: Date, days: number) {
    return this.subscriptions.applyPayment(
      tx, order.userId, Number(order.telegramId), order.mainSquadUuid, appliedAt, days,
    );
  }

  async reportProvisioningFailure(tx: Prisma.TransactionClient, userId: string, confirmedUntil: Date | null) {
    const pending = await tx.order.findMany({
      where: { userId, accessExpiresAt: confirmedUntil ? { gt: confirmedUntil } : { not: null } },
    });
    const orders = pending.length ? pending : await tx.order.findMany({
      where: { userId, kind: { in: ['SUBSCRIPTION', 'DEVICE_ADDON'] }, appliedAt: { not: null }, accessExpiresAt: null },
      orderBy: { appliedAt: 'desc' },
      take: 1,
    });
    for (const order of orders) {
      await this.notice(tx, order, 'access_unissued', 'Оплата подтверждена, Remnawave пока не выдала доступ');
    }
  }

  async reportWhiteFailure(tx: Prisma.TransactionClient, userId: string, issuedAt: Date | null) {
    const orders = await tx.order.findMany({
      where: { userId, kind: { in: ['TRAFFIC_PACKAGE', 'DEVICE_ADDON'] }, appliedAt: issuedAt ? { gte: issuedAt } : { not: null } },
    });
    for (const order of orders) {
      const message = order.kind === 'DEVICE_ADDON'
        ? 'Оплата подтверждена, Remnawave пока не обновила лимит белого аккаунта'
        : 'Оплата подтверждена, Remnawave пока не выдала пакет трафика';
      await this.notice(tx, order, 'access_unissued', message);
    }
  }

  private schedule(tx: Prisma.TransactionClient, order: StoredOrder, state: OrderState, now: Date) {
    const interval = order.hiddenAt ? backoff(order.checkAttempts) : checkIntervalMs;
    const due = now.getTime() + interval;
    return this.save(tx, order, {
      state,
      nextCheckAt: new Date(order.hiddenAt ? due : Math.min(due, order.linkExpiresAt.getTime())),
      checkAttempts: order.hiddenAt ? { increment: 1 } : 0,
    });
  }

  private async uncertain(tx: Prisma.TransactionClient, order: StoredOrder, now: Date): Promise<Outcome> {
    const state = order.state === 'PAID' || order.state === 'CLOSED' ? order.state : 'UNKNOWN';
    return { order: await this.schedule(tx, order, state, now), unavailable: true };
  }

  private async finish(
    tx: Prisma.TransactionClient, order: StoredOrder, state: OrderState, now: Date,
    data: Prisma.OrderUpdateInput = {},
  ): Promise<Outcome> {
    return { order: await this.save(tx, order, {
      state, hiddenAt: order.hiddenAt ?? now, nextCheckAt: null, ...data,
    }) };
  }

  private async notice(tx: Prisma.TransactionClient, order: Order, kind: string, text: string) {
    await tx.billingNotice.createMany({
      data: {
        orderId: order.id, kind, telegramId: BigInt(this.config.adminTelegramId),
        text: `${text}\nЗаказ ${order.id}`,
      },
      skipDuplicates: true,
    });
  }

  private save(tx: Prisma.TransactionClient, order: Order, data: Prisma.OrderUpdateInput) {
    return tx.order.update({ where: { id: order.id }, data, include: { payment: true } });
  }
}
