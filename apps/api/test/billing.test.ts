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
  for (const action of ['check', 'cancel', 'replace']) {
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

it('expires the visible invoice after ten minutes and backs off while its old payment is PENDING', async () => {
  const order = await start(103);
  const old = await database.client.order.findUniqueOrThrow({ where: { id: order.id } });
  const link = await linkFor(order);
  const payment = consume(link, 'PENDING');
  expect(Date.parse(order.deadline!) - old.createdAt.getTime()).toBe(600_000);
  expect(order.deadline).toBe(link.expiresAt.toISOString());
  expect(await (await request(103, `/orders/${order.id}/check`)).json())
    .toMatchObject({ state: 'WAITING', canCancel: true, deadline: order.deadline, transactionPending: true });

  const elapsed = new Date(Date.now() - 1_000);
  link.expiresAt = elapsed;
  await database.client.order.update({ where: { id: order.id }, data: { linkExpiresAt: elapsed } });
  const overview: MiniappStatus = await (await request(103)).json();
  expect(overview.billing?.order).toBeNull();

  const replacement = await start(103);
  expect(replacement.id).not.toBe(order.id);
  expect((await database.client.order.findUniqueOrThrow({ where: { id: replacement.id } })).idempotencyKey)
    .not.toBe(old.idempotencyKey);

  const scheduled = async () => (await database.client.order.findUniqueOrThrow({ where: { id: order.id } })).nextCheckAt!;
  const before = Date.now();
  expect((await billing.operate(order.id, 'recheck')).state).toBe('WAITING');
  const firstDelay = (await scheduled()).getTime() - before;
  const again = Date.now();
  expect((await billing.operate(order.id, 'recheck')).state).toBe('WAITING');
  expect((await scheduled()).getTime() - again).toBeGreaterThan(firstDelay + 10_000);
  expect(await database.client.billingNotice.count({ where: { orderId: order.id } })).toBe(0);
  payment.status = 'CANCELED';
  const linkReads = provider.getLink.mock.calls.length;
  expect((await billing.operate(order.id, 'recheck')).state).toBe('CLOSED');
  expect(provider.getLink.mock.calls.length).toBe(linkReads);
  expect(await scheduled()).toBeNull();
});

it('hides a canceled invoice immediately and re-reads a revision conflict in the background', async () => {
  const order = await start(104);
  const link = await linkFor(order);
  provider.deactivate.mockImplementationOnce(async (id, revision) => {
    expect(id).toBe(link.id);
    expect(revision).toBe('1');
    consume(link, 'PENDING');
    throw new PlategaError('LINK_STATE_CHANGED', false, true);
  });
  const calls = provider.deactivate.mock.calls.length;
  expect((await request(104, `/orders/${order.id}/cancel`)).status).toBe(200);
  expect((await (await request(104)).json()).billing.order).toBeNull();
  expect(provider.deactivate.mock.calls.length).toBe(calls);
  expect((await start(104)).id).not.toBe(order.id);
  expect((await billing.operate(order.id, 'recheck')).state).toBe('WAITING');
  expect(provider.deactivate.mock.calls.length).toBe(calls + 1);
  expect(await database.client.payment.findUnique({ where: { orderId: order.id } }))
    .toMatchObject({ status: 'PENDING' });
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

it('alerts once for a confirmed payment when provisioning keeps failing while its task stays retryable', async () => {
  const order = await start(115);
  consume(await linkFor(order), 'CONFIRMED');
  expect((await billing.operate(order.id, 'recheck')).state).toBe('PAID');
  const worker = new TrialWorker(database, tasks, trials, {
    findTrial: vi.fn(),
    createTrial: vi.fn(),
    provisionPaid: vi.fn().mockRejectedValue(new Error('Unavailable panel')),
  }, billing.reportProvisioningFailure.bind(billing));

  const now = Date.now();
  for (const delay of [0, 6_000, 17_000, 38_000]) {
    expect(await worker.processNext(new Date(now + delay))).toBe(true);
  }
  expect(await database.client.billingNotice.findMany({ where: { orderId: order.id } }))
    .toMatchObject([{ kind: 'access_unissued', telegramId: 99n }]);
  expect((await (await request(115)).json()).access).toEqual({ status: 'updating' });
});

it('has the operator report unknown settlement without keeping an invoice visible', async () => {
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
  expect((await start(108)).id).not.toBe(order.id);
  expect(await database.client.billingNotice.count({ where: { orderId: order.id } })).toBe(0);
});

it('does not apply a confirmed payment with the wrong amount and alerts the operator once', async () => {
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
  await billing.operate(order.id, 'recheck');
  expect(await database.client.billingNotice.findMany({ where: { orderId: order.id } }))
    .toMatchObject([{ kind: 'amount_mismatch', telegramId: 99n }]);
});

it('replaces an unused link once under concurrent requests and disables it in the background', async () => {
  const old = await start(110);
  const link = await linkFor(old);
  const path = `/orders/${old.id}/replace`;
  const requests = await Promise.all([request(110, path), request(110, path)]);
  expect(requests.map((response) => response.status)).toEqual([200, 200]);
  const [first, second]: BillingOrder[] = await Promise.all(requests.map((response) => response.json()));
  expect(first.id).not.toBe(old.id);
  expect(second.id).toBe(first.id);
  expect(link.active).toBe(true);
  expect((await billing.operate(old.id, 'recheck')).state).toBe('CLOSED');
  expect(link.active).toBe(false);
  expect((await start(110)).id).toBe(first.id);
});

it.each(['old-first', 'new-first', 'concurrent'])('credits both confirmed transactions exactly once (%s)', async (sequence) => {
  const telegramId = sequence === 'old-first' ? 111 : sequence === 'new-first' ? 112 : 116;
  const old = await start(telegramId);
  const oldLink = await linkFor(old);
  const oldPayment = consume(oldLink, 'PENDING');
  const response = await request(telegramId, `/orders/${old.id}/replace`);
  expect(response.status).toBe(200);
  const newer: BillingOrder = await response.json();
  const newerLink = await linkFor(newer);

  const confirm = async (order: BillingOrder, link: PaymentLink, payment: PaymentStatus) => {
    payment.status = 'CONFIRMED';
    expect((await callback(link, payment)).status).toBe(200);
    expect((await callback(link, payment)).status).toBe(200);
    await processCallbacks(order.id);
    return database.client.order.findUniqueOrThrow({ where: { id: order.id } });
  };
  if (sequence === 'old-first') {
    await confirm(old, oldLink, oldPayment);
    expect((await start(telegramId)).id).toBe(newer.id);
    await confirm(newer, newerLink, consume(newerLink, 'PENDING'));
  } else if (sequence === 'new-first') {
    await confirm(newer, newerLink, consume(newerLink, 'PENDING'));
    await confirm(old, oldLink, oldPayment);
  } else {
    await Promise.all([
      confirm(old, oldLink, oldPayment),
      confirm(newer, newerLink, consume(newerLink, 'PENDING')),
    ]);
  }
  const applied = await database.client.order.findMany({
    where: { id: { in: [old.id, newer.id] } }, orderBy: { appliedAt: 'asc' },
  });
  expect(applied.map((order) => order.state)).toEqual(['PAID', 'PAID']);
  const access = await database.client.subscription.findUniqueOrThrow({ where: { userId: applied[0].userId } });
  expect(access.paidUntil!.getTime()).toBe(applied[0].appliedAt!.getTime() + 60 * 86_400_000);
  expect(await database.client.billingNotice.count({ where: { orderId: { in: [old.id, newer.id] } } })).toBe(0);
});

it('closes an expired invoice whose link was never presented after a lost response', async () => {
  provider.createLink.mockRejectedValueOnce(new PlategaError('lost response', true));
  const order = await start(113);
  expect(order.url).toBeNull();
  await database.client.order.update({
    where: { id: order.id }, data: { linkExpiresAt: new Date(0) },
  });
  expect((await billing.operate(order.id, 'recheck')).state).toBe('CLOSED');
  const closed = await database.client.order.findUniqueOrThrow({ where: { id: order.id } });
  expect(closed.nextCheckAt).toBeNull();
  expect(await database.client.billingNotice.count({ where: { orderId: order.id } })).toBe(0);
});

it('allows five new invoices per rolling hour and leaves the fifth visible when replacement hits the limit', async () => {
  const first = await start(114);
  let current = first;
  for (let i = 0; i < 4; i++) {
    const response = await request(114, `/orders/${current.id}/replace`);
    expect(response.status).toBe(200);
    current = await response.json();
  }
  const limit = await request(114, `/orders/${current.id}/replace`);
  expect(limit.status).toBe(429);
  expect((await start(114)).id).toBe(current.id);
  await database.client.order.update({
    where: { id: first.id }, data: { createdAt: new Date(Date.now() - 3_600_001) },
  });
  const next = await request(114, `/orders/${current.id}/replace`);
  expect(next.status).toBe(200);
  expect((await next.json()).id).not.toBe(current.id);
});
