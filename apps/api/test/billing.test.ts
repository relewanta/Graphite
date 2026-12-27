import { createHmac, randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { BillingOrder, MiniappStatus } from '@graphite/shared';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { readBillingConfig, readDatabaseUrl } from '../src/env.js';
import type { PaymentLink, PaymentStatus, Platega } from '../src/billing/platega.js';

const dist = '../dist/';
const { createApp }: typeof import('../src/app.module.js') = await import(dist + 'app.module.js');
const { DatabaseService }: typeof import('../src/database.service.js') = await import(dist + 'database.service.js');
const { PanelTasks }: typeof import('../src/panel/panel-tasks.js') = await import(dist + 'panel/panel-tasks.js');
const { TrialsService }: typeof import('../src/subscriptions/trials.service.js') = await import(dist + 'subscriptions/trials.service.js');
const { TrialWorker }: typeof import('../src/subscriptions/trial-worker.js') = await import(dist + 'subscriptions/trial-worker.js');
const { BillingService }: typeof import('../src/billing/billing.service.js') = await import(dist + 'billing/billing.service.js');
const { BillingWorker }: typeof import('../src/billing/billing-worker.js') = await import(dist + 'billing/billing-worker.js');
const { PlategaError }: typeof import('../src/billing/platega.js') = await import(dist + 'billing/platega.js');

const config = {
  baseUrl: 'https://platega.example.test', merchantId: randomUUID(), secret: 'fixture-only',
  priceKopecks: 100, adminTelegramId: 99, retryWindowMs: 120_000,
  miniappUrl: 'https://graphite.example.test', mainSquadUuid: '56e53ade-2182-46cf-a3af-5b1887d7e276',
};
const botToken = 'test-bot-token';
const schema = `graphite_billing_${randomUUID().replaceAll('-', '')}`;
const workspace = fileURLToPath(new URL('../../../', import.meta.url));
const links = new Map<string, PaymentLink>();
const payments = new Map<string, PaymentStatus>();
const keys = new Map<string, string>();
let app: Awaited<ReturnType<typeof createApp>>;
let database: InstanceType<typeof DatabaseService>;
let databaseUrl: string;
let billing: InstanceType<typeof BillingService>;
let trials: InstanceType<typeof TrialsService>;
let tasks: InstanceType<typeof PanelTasks>;
const sendMessage = vi.fn().mockResolvedValue(undefined);
const provider = {
  createLink: vi.fn<Platega['createLink']>(async (body, key) => {
    const known = keys.get(key);
    if (known) return getLink(known);
    const input = JSON.parse(body);
    expect(input).toMatchObject({
      usageMode: 1, paymentMode: 1, paymentMethod: 2, currency: 'RUB',
      minAmount: '1.00', maxAmount: '1.00', payload: input.orderId,
      return: config.miniappUrl, failedUrl: config.miniappUrl,
    });
    expect(input).not.toHaveProperty('email');
    expect((await database.client.order.findUniqueOrThrow({ where: { id: input.orderId } })).requestBody).toBe(body);
    const id = randomUUID();
    const link: PaymentLink = {
      id, url: `https://pay.example.test/${id}`, active: true, revision: '1',
      expiresAt: new Date(input.expiresAt), orderId: input.orderId, payload: input.payload,
      usageMode: 1, paymentMode: 1, paymentMethod: 2, currency: 'RUB',
      minAmount: 100, maxAmount: 100, consumedTransactionId: null, transactionsCount: 0,
    };
    keys.set(key, id);
    links.set(id, link);
    return { ...link };
  }),
  getLink: vi.fn<Platega['getLink']>(async (id) => ({ ...getLink(id) })),
  transactions: vi.fn<Platega['transactions']>(async (id) => {
    const paymentId = getLink(id).consumedTransactionId;
    return paymentId ? [{ id: paymentId, paymentLinkId: id }] : [];
  }),
  deactivate: vi.fn<Platega['deactivate']>(async (id, revision) => {
    const link = getLink(id);
    expect(revision).toBe(link.revision);
    link.active = false;
  }),
  transaction: vi.fn<Platega['transaction']>(async (id) => {
    const payment = payments.get(id);
    if (!payment) throw new Error('Missing fixture payment');
    return { ...payment };
  }),
} satisfies Platega;
const createLink = provider.createLink.getMockImplementation()!;

function getLink(id: string) {
  const link = links.get(id);
  if (!link) throw new Error('Missing fixture link');
  return link;
}

beforeAll(async () => {
  const url = new URL(readDatabaseUrl(process.env));
  url.searchParams.set('schema', schema);
  databaseUrl = url.toString();
  execFileSync('pnpm', ['--filter', '@graphite/api', 'db:migrate:deploy'], {
    cwd: workspace, env: { ...process.env, DATABASE_URL: databaseUrl }, stdio: 'pipe',
  });
  database = new DatabaseService(databaseUrl);
  tasks = new PanelTasks(database);
  trials = new TrialsService(database, tasks);
  billing = new BillingService(database, trials, config, provider);
  app = await createApp(databaseUrl, { botToken, mainSquadUuid: config.mainSquadUuid }, config, provider);
  await app.listen(0, '127.0.0.1');
}, 30_000);

afterAll(async () => {
  await app?.close();
  if (database) {
    await database.client.$executeRawUnsafe(`DROP SCHEMA "${schema}" CASCADE`);
    await database.onApplicationShutdown();
  }
});

function initData(id: number, timestamp = Math.floor(Date.now() / 1000)): string {
  const params = new URLSearchParams({ auth_date: String(timestamp), user: JSON.stringify({ id }) });
  const message = [...params.entries()].map(([key, value]) => `${key}=${value}`).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
  params.set('hash', createHmac('sha256', secret).update(message).digest('hex'));
  return params.toString();
}

async function request(id: number, path = '', timestamp?: number) {
  return fetch(`${await app.getUrl()}/api/miniapp${path}`, {
    method: path ? 'POST' : 'GET', headers: { Authorization: `tma ${initData(id, timestamp)}` },
  });
}

async function start(id: number): Promise<BillingOrder> {
  const response = await request(id, '/renewal');
  expect(response.status).toBe(200);
  return response.json();
}

async function linkFor(order: BillingOrder) {
  const stored = await database.client.order.findUniqueOrThrow({ where: { id: order.id } });
  return getLink(stored.linkId ?? '');
}

function consume(link: PaymentLink, status: string) {
  const payment: PaymentStatus = {
    id: randomUUID(), status, payload: link.orderId, amountKopecks: 100,
    currency: 'RUB', paymentMethod: 'SBPQR', remainingMs: 120_000,
  };
  payments.set(payment.id, payment);
  link.consumedTransactionId = payment.id;
  link.transactionsCount = 1;
  link.revision = '2';
  link.active = false;
  return payment;
}

async function callback(link: PaymentLink, payment: PaymentStatus, secret = config.secret, refundId?: string) {
  return fetch(`${await app.getUrl()}/api/billing/platega/callback`, {
    method: 'POST',
    headers: { 'X-MerchantId': config.merchantId, 'X-Secret': secret, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: payment.id, status: payment.status, amount: 1, currency: 'RUB',
      paymentMethod: 2, payload: payment.payload, paymentLinkId: link.id,
      ...(refundId ? { refundId, refundStatus: 'Succeeded' } : {}),
    }),
  });
}

async function processCallbacks(id: string) {
  const events = await database.client.billingCallback.findMany({
    where: { orderId: id, nextCheckAt: { not: null } },
  });
  await Promise.all(events.flatMap((event) => [billing.processCallback(event), billing.processCallback(event)]));
}

it('defaults to disabled and validates positive prices when enabled', () => {
  expect(readBillingConfig({})).toBeNull();
  expect(() => readBillingConfig({
    BILLING_ENABLED: 'true', PLATEGA_MERCHANT_ID: config.merchantId, PLATEGA_SECRET: config.secret,
    PLAN_PRICE_KOPECKS: '1.5',
  })).toThrow(/PLAN_PRICE_KOPECKS/);
});

it('serializes concurrent starts, rejects foreign orders and returns 401 on expired initData', async () => {
  const before = provider.createLink.mock.calls.length;
  const [a, b] = await Promise.all([start(100), start(100)]);
  expect(a.id).toBe(b.id);
  expect(provider.createLink.mock.calls.length - before).toBe(1);
  const response: MiniappStatus = await (await request(100)).json();
  expect(response.billing?.order).toMatchObject({ id: a.id, canCancel: true, url: (await linkFor(a)).url });
  for (const action of ['check', 'cancel']) {
    expect((await request(101, `/orders/${a.id}/${action}`)).status).toBe(404);
    expect((await request(100, `/orders/${a.id}/${action}`, 1)).status).toBe(401);
  }
  expect((await request(100, '/renewal', 1)).status).toBe(401);
});

it('replays a timeout using the byte-identical persisted body and key', async () => {
  provider.createLink.mockImplementationOnce(async (body, key) => {
    await createLink(body, key);
    throw new PlategaError('Simulated lost response', true);
  });
  const order = await start(102);
  await database.client.order.update({ where: { id: order.id }, data: {
    createStartedAt: new Date(Date.now() - 20_000),
  } });
  expect((await billing.operate(order.id, 'recheck')).state).toBe('WAITING');
  const calls = provider.createLink.mock.calls.filter(([body]) => body.includes(order.id));
  expect(calls).toHaveLength(2);
  expect(calls[1]).toEqual(calls[0]);
  expect((await linkFor(order)).orderId).toBe(order.id);
});

it('keeps abandoned PENDING blocked until confirmed CANCELED and then requires an explicit new start', async () => {
  const order = await start(103);
  const link = await linkFor(order);
  const payment = consume(link, 'PENDING');
  const checked = await request(103, `/orders/${order.id}/check`);
  expect(await checked.json()).toMatchObject({ state: 'WAITING', canCancel: false, url: link.url, transactionPending: true });
  await database.client.order.update({ where: { id: order.id }, data: { paymentDeadline: new Date(0) } });
  expect((await billing.operate(order.id, 'recheck')).state).toBe('UNKNOWN');
  expect((await start(103)).id).toBe(order.id);
  payment.status = 'CANCELED';
  expect((await billing.operate(order.id, 'recheck')).state).toBe('CLOSED');
  const stored = await database.client.order.findUniqueOrThrow({ where: { id: order.id } });
  expect(await database.client.order.count({ where: { userId: stored.userId } })).toBe(1);
  const replacement = await start(103);
  expect(replacement.id).not.toBe(order.id);
  expect((await database.client.order.findUniqueOrThrow({ where: { id: replacement.id } })).idempotencyKey)
    .not.toBe(stored.idempotencyKey);
});

it('re-reads a revision conflict and keeps the transaction created during cancellation', async () => {
  const order = await start(104);
  const link = await linkFor(order);
  provider.deactivate.mockImplementationOnce(async (id, revision) => {
    expect(id).toBe(link.id);
    expect(revision).toBe('1');
    consume(link, 'PENDING');
    throw new PlategaError('LINK_STATE_CHANGED', false, true);
  });
  expect((await billing.operate(order.id, 'close')).state).toBe('WAITING');
  expect((await start(104)).id).toBe(order.id);
  const unused = await start(105);
  expect((await billing.operate(unused.id, 'close')).state).toBe('CLOSED');
  expect((await linkFor(unused)).active).toBe(false);
});

it('persists concurrent callbacks, provisions without trial after a restart and preserves access after refunds', async () => {
  const order = await start(106);
  const link = await linkFor(order);
  const payment = consume(link, 'CONFIRMED');
  expect((await callback(link, payment, 'wrong')).status).toBe(401);
  const responses = await Promise.all([callback(link, payment), callback(link, payment)]);
  expect(responses.map((response) => response.status)).toEqual([200, 200]);
  expect(await database.client.billingCallback.count({ where: { orderId: order.id } })).toBe(1);
  await processCallbacks(order.id);
  const applied = await database.client.order.findUniqueOrThrow({ where: { id: order.id } });
  const desired = await database.client.subscription.findUniqueOrThrow({ where: { userId: applied.userId } });
  expect(desired.paidUntil?.getTime()).toBe(applied.appliedAt!.getTime() + 30 * 86_400_000);
  expect((await (await request(106)).json()).access).toEqual({ status: 'updating' });

  const provisionPaid = vi.fn()
    .mockRejectedValueOnce(new Error('Simulated panel outage after account creation'))
    .mockResolvedValue({ id: 42, subscriptionUrl: 'https://vpn.example.test/sub/test' });
  const panel = { findTrial: vi.fn(), createTrial: vi.fn(), provisionPaid };
  const worker = new TrialWorker(database, tasks, trials, panel);
  const time = new Date();
  expect(await worker.processNext(time)).toBe(true);
  expect((await (await request(106)).json()).access).toEqual({ status: 'updating' });
  const restarted = new TrialWorker(database, new PanelTasks(database), trials, panel);
  expect(await restarted.processNext(new Date(time.getTime() + 6_000))).toBe(true);
  expect(provisionPaid).toHaveBeenCalledTimes(2);
  expect(provisionPaid.mock.calls[1][0]).toMatchObject({
    expiresAt: desired.paidUntil, telegramId: 106n, mainSquadUuid: config.mainSquadUuid,
  });
  const issued = await database.client.subscription.findUniqueOrThrow({ where: { id: desired.id } });
  expect(issued).toMatchObject({ panelUserId: 42n, expiresAt: desired.paidUntil });
  const task = await database.client.panelTask.findUniqueOrThrow({ where: { subscriptionId: issued.id } });

  const firstRefund = randomUUID();
  const secondRefund = randomUUID();
  for (const [status, refund, kind] of [
    ['PARTIALLY_REFUNDED', firstRefund, 'PARTIALLY_REFUNDED'],
    ['PARTIALLY_REFUNDED', secondRefund, `PARTIALLY_REFUNDED:${secondRefund}`],
    ['CHARGEBACKED', randomUUID(), 'CHARGEBACKED'],
  ]) {
    payment.status = status;
    expect((await callback(link, payment, config.secret, refund)).status).toBe(200);
    expect((await callback(link, payment, config.secret, refund)).status).toBe(200);
    await processCallbacks(order.id);
    expect(await database.client.billingNotice.count({ where: { orderId: order.id, kind } })).toBe(1);
  }
  const dispatcher = new BillingWorker(database, billing, { sendMessage });
  for (let i = 0; i < 10; i++) await dispatcher.process();
  expect(sendMessage.mock.calls.filter(([, message]) => String(message).includes(order.id))).toEqual([
    ['99', expect.stringContaining('PARTIALLY_REFUNDED')],
    ['99', expect.stringContaining('PARTIALLY_REFUNDED')],
    ['99', expect.stringContaining('CHARGEBACKED')],
  ]);
  expect(await database.client.subscription.findUniqueOrThrow({ where: { id: issued.id } })).toEqual(issued);
  expect(await database.client.panelTask.findUniqueOrThrow({ where: { id: task.id } })).toEqual(task);
});

it('applies a late confirmation once and keeps a superseded PENDING transaction under review', async () => {
  const old = await start(107);
  const link = await linkFor(old);
  const payment = consume(link, 'CANCELED');
  expect((await billing.operate(old.id, 'recheck')).state).toBe('CLOSED');
  const newer = await start(107);
  const newerLink = await linkFor(newer);
  const pending = consume(newerLink, 'PENDING');
  payment.status = 'CONFIRMED';
  expect((await callback(link, payment)).status).toBe(200);
  await processCallbacks(old.id);
  expect(await database.client.order.findUniqueOrThrow({ where: { id: old.id } })).toMatchObject({ state: 'PAID' });
  expect(await database.client.order.findUniqueOrThrow({ where: { id: newer.id } })).toMatchObject({
    state: 'CLOSING', superseded: true,
  });
  const count = provider.deactivate.mock.calls.length;
  expect((await billing.operate(newer.id, 'close')).state).toBe('WAITING');
  expect(provider.deactivate.mock.calls.length).toBe(count);
  pending.status = 'CONFIRMED';
  expect((await billing.operate(newer.id, 'recheck')).state).toBe('UNKNOWN');
  const stored = await database.client.order.findUniqueOrThrow({ where: { id: newer.id } });
  expect(stored.appliedAt).toBeNull();
  expect(await database.client.billingNotice.count({ where: { orderId: newer.id, kind: 'extra_payment' } })).toBe(1);
});

it('keeps an unknown order locked when the operator runs close', async () => {
  provider.createLink.mockRejectedValueOnce(new PlategaError('IDEMPOTENCY_CONFLICT', false));
  const order = await start(108);
  expect(order.state).toBe('UNKNOWN');
  const result = spawnSync(process.execPath, ['apps/api/dist/billing/order-main.js', order.id, 'close'], {
    cwd: workspace,
    env: {
      ...process.env, DATABASE_URL: databaseUrl, BILLING_ENABLED: 'true',
      PLATEGA_BASE_URL: config.baseUrl, PLATEGA_MERCHANT_ID: config.merchantId, PLATEGA_SECRET: config.secret,
      PLAN_PRICE_KOPECKS: '100', BILLING_ADMIN_TELEGRAM_ID: '99', MINIAPP_URL: config.miniappUrl,
      REMNAWAVE_MAIN_SQUAD_UUID: config.mainSquadUuid, PLATEGA_IDEMPOTENCY_WINDOW_SECONDS: '',
    },
    encoding: 'utf8',
  });
  expect(result.status).toBe(1);
  expect(result.stdout).toContain('"state":"UNKNOWN"');
  expect(await database.client.billingAudit.findFirst({ where: { orderId: order.id, action: 'close' } }))
    .toMatchObject({ result: 'UNKNOWN:UNAVAILABLE' });
  expect((await start(108)).id).toBe(order.id);
});

it('rejects a confirmed payment with the wrong amount and leaves its order locked', async () => {
  const order = await start(109);
  const payment = consume(await linkFor(order), 'CONFIRMED');
  payment.amountKopecks = 101;
  const response = await request(109, `/orders/${order.id}/check`);
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({
    message: 'Не удалось проверить оплату. Счёт не изменён — попробуйте ещё раз',
  });
  const result = await database.client.order.findUniqueOrThrow({ where: { id: order.id } });
  expect(result).toMatchObject({ state: 'UNKNOWN', appliedAt: null });
  expect(await database.client.subscription.findUnique({ where: { userId: result.userId } })).toBeNull();
  expect((await start(109)).id).toBe(order.id);
});

it('queues the closure of a matching replacement that has no transaction after late confirmation', async () => {
  const old = await start(110);
  const link = await linkFor(old);
  const payment = consume(link, 'CANCELED');
  expect((await billing.operate(old.id, 'recheck')).state).toBe('CLOSED');
  const replacement = await start(110);
  const replacementLink = await linkFor(replacement);
  payment.status = 'CONFIRMED';
  expect((await callback(link, payment)).status).toBe(200);
  await processCallbacks(old.id);
  const paid = await database.client.order.findUniqueOrThrow({ where: { id: old.id } });
  expect(paid.state).toBe('PAID');
  const queued = await database.client.order.findUniqueOrThrow({ where: { id: replacement.id } });
  expect(queued).toMatchObject({ state: 'CLOSING', superseded: true, closeRequested: true });
  expect(queued.nextCheckAt).not.toBeNull();
  expect((await billing.operate(replacement.id, 'recheck')).state).toBe('CLOSED');
  expect(replacementLink.active).toBe(false);
});

it('routes late confirmation to the operator when a newer order was already paid', async () => {
  const old = await start(111);
  const link = await linkFor(old);
  const payment = consume(link, 'CANCELED');
  expect((await billing.operate(old.id, 'recheck')).state).toBe('CLOSED');
  const newer = await start(111);
  consume(await linkFor(newer), 'CONFIRMED');
  expect((await billing.operate(newer.id, 'recheck')).state).toBe('PAID');
  const applied = await database.client.order.findUniqueOrThrow({ where: { id: newer.id } });
  const access = await database.client.subscription.findUniqueOrThrow({ where: { userId: applied.userId } });
  payment.status = 'CONFIRMED';
  expect((await callback(link, payment)).status).toBe(200);
  await processCallbacks(old.id);
  expect(await database.client.order.findUniqueOrThrow({ where: { id: old.id } }))
    .toMatchObject({ state: 'REVIEW', appliedAt: null });
  expect(await database.client.subscription.findUniqueOrThrow({ where: { id: access.id } })).toEqual(access);
  expect(await database.client.billingNotice.count({ where: { orderId: old.id, kind: 'extra_payment' } })).toBe(1);
});
