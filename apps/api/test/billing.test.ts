import { createHash, createHmac, randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { request as httpRequest } from 'node:http';
import { GrammyError } from 'grammy';
import type { Api } from 'grammy';
import type { BillingOrder, MiniappStatus } from '@graphite/shared';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { readBillingConfig, readDatabaseUrl } from '../src/env.js';
import type { WhitePanel } from '../src/panel/remnawave.js';
import type { PanelSubscriptionClient } from '../src/panel/subscription-client.js';
import type { PaymentLink, PaymentStatus, Platega } from '../src/billing/platega.js';

const dist = '../dist/';
const { createApp }: typeof import('../src/app.module.js') = await import(dist + 'app.module.js');
const { DatabaseService }: typeof import('../src/database.service.js') = await import(dist + 'database.service.js');
const { PanelTasks }: typeof import('../src/panel/panel-tasks.js') = await import(dist + 'panel/panel-tasks.js');
const { TrialsService }: typeof import('../src/subscriptions/trials.service.js') = await import(dist + 'subscriptions/trials.service.js');
const { TrialWorker }: typeof import('../src/subscriptions/trial-worker.js') = await import(dist + 'subscriptions/trial-worker.js');
const { BillingService }: typeof import('../src/billing/billing.service.js') = await import(dist + 'billing/billing.service.js');
const { BillingNoticeSender }: typeof import('../src/billing/billing-worker.js') = await import(dist + 'billing/billing-worker.js');
const { PlategaError }: typeof import('../src/billing/platega.js') = await import(dist + 'billing/platega.js');

const { WhiteAccess }: typeof import('../src/panel/white-access.js') = await import(dist + 'panel/white-access.js');
const { SubscriptionReminders }: typeof import('../src/notifications/subscription-reminders.js') =
  await import(dist + 'notifications/subscription-reminders.js');

const whiteSquad = 'c8c4095e-c53a-4b88-afcc-43a8cc37543b';
const packageBytes = 10_737_418_240;
const packagePrice = 123;
const trialBytes = 1_073_741_824;
const whitePanel = {
  provisionWhite: vi.fn<WhitePanel['provisionWhite']>(),
  whiteTraffic: vi.fn<WhitePanel['whiteTraffic']>(),
} satisfies WhitePanel;
const publicPanel = { fetchProfile: vi.fn<PanelSubscriptionClient['fetchProfile']>() };

const config = {
  baseUrl: 'https://platega.example.test', merchantId: randomUUID(), secret: 'fixture-only',
  whitePackages: [
    { bytes: packageBytes, priceKopecks: packagePrice },
    { bytes: 50 * trialBytes, priceKopecks: 100 },
    { bytes: 100 * trialBytes, priceKopecks: 100 },
  ],
  priceKopecks: 100, devicePriceKopecks: 100, adminTelegramId: 99, retryWindowMs: 120_000,
  miniappUrl: 'https://graphite.example.test', mainSquadUuid: '56e53ade-2182-46cf-a3af-5b1887d7e276',
};
const admin = {
  key: Buffer.alloc(32, 1),
  host: 'admin.example.test',
  origin: 'https://admin.example.test',
  operatorId: config.adminTelegramId,
  miniappUrl: config.miniappUrl,
  squad: config.mainSquadUuid,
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
    const order = await database.client.order.findUniqueOrThrow({ where: { id: input.orderId } });
    let price = order.amountKopecks;
    if (order.kind === 'TRAFFIC_PACKAGE') {
      const offer = config.whitePackages.find(({ bytes }) => BigInt(bytes) === order.trafficBytes);
      if (!offer) throw new Error('Missing fixture package');
      price = offer.priceKopecks;
    } else if (order.kind === 'SUBSCRIPTION') {
      price = config.priceKopecks + (order.devices - 3) * config.devicePriceKopecks;
    }
    expect(input).toMatchObject({
      usageMode: 1, paymentMode: 1, paymentMethod: 2, currency: 'RUB',
      minAmount: (price / 100).toFixed(2), maxAmount: (price / 100).toFixed(2), payload: input.orderId,
      return: config.miniappUrl, failedUrl: config.miniappUrl,
    });
    expect(input).not.toHaveProperty('email');
    expect(order.requestBody).toBe(body);
    const id = randomUUID();
    const link: PaymentLink = {
      id, url: `https://pay.example.test/${id}`, active: true, revision: '1',
      expiresAt: new Date(input.expiresAt), orderId: input.orderId, payload: input.payload,
      usageMode: 1, paymentMode: 1, paymentMethod: 2, currency: 'RUB',
      minAmount: price, maxAmount: price, consumedTransactionId: null, transactionsCount: 0,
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
  app = await createApp(databaseUrl, { botToken, mainSquadUuid: config.mainSquadUuid, whiteEnabled: true,
    subscriptionOrigin: 'https://subs.example.test' },
    config, provider, { panel: whitePanel, squadUuid: whiteSquad }, admin, publicPanel);
  await app.listen(0, '127.0.0.1');
  admin.host = new URL(await app.getUrl()).host;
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

async function request(id: number, path = '', timestamp?: number, body?: object) {
  return fetch(`${await app.getUrl()}/api/miniapp${path}`, {
    method: path && !['/white-traffic', '/history', '?onboarding=1'].includes(path) ? 'POST' : 'GET',
    headers: { Authorization: `tma ${initData(id, timestamp)}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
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
    id: randomUUID(), status, payload: link.orderId, amountKopecks: link.minAmount,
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
  if (link.minAmount === null) throw new Error('Missing fixture link amount.');
  return fetch(`${await app.getUrl()}/api/billing/platega/callback`, {
    method: 'POST',
    headers: { 'X-MerchantId': config.merchantId, 'X-Secret': secret, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: payment.id, status: payment.status, amount: link.minAmount / 100, currency: 'RUB',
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
  const env = {
    BILLING_ENABLED: 'true', PLATEGA_MERCHANT_ID: config.merchantId, PLATEGA_SECRET: config.secret,
    PLAN_PRICE_KOPECKS: '100', DEVICE_PRICE_KOPECKS: '100', BILLING_ADMIN_TELEGRAM_ID: '99', MINIAPP_URL: config.miniappUrl,
    REMNAWAVE_MAIN_SQUAD_UUID: config.mainSquadUuid, REMNAWAVE_WHITE_SQUAD_UUID: whiteSquad,
    WHITE_TRAFFIC_10_GB_PRICE_KOPECKS: '100', WHITE_TRAFFIC_50_GB_PRICE_KOPECKS: '100',
    WHITE_TRAFFIC_100_GB_PRICE_KOPECKS: '100',
  };
  expect(readBillingConfig(env)).toMatchObject({ priceKopecks: 100, devicePriceKopecks: 100,
    whitePackages: [10, 50, 100].map((gb) => ({ bytes: gb * trialBytes, priceKopecks: 100 })),
  });
  expect(readBillingConfig({ ...env, PLAN_PRICE_KOPECKS: '19900', DEVICE_PRICE_KOPECKS: '4900',
    WHITE_TRAFFIC_10_GB_PRICE_KOPECKS: '1000', WHITE_TRAFFIC_50_GB_PRICE_KOPECKS: '5000',
    WHITE_TRAFFIC_100_GB_PRICE_KOPECKS: '10000',
  })).toMatchObject({ priceKopecks: 19_900, devicePriceKopecks: 4_900,
    whitePackages: [10, 50, 100].map((gb) => ({ bytes: gb * trialBytes, priceKopecks: gb * 100 })),
  });
  expect(() => readBillingConfig({ ...env, DEVICE_PRICE_KOPECKS: '0' })).toThrow(/DEVICE_PRICE_KOPECKS/);
  expect(() => readBillingConfig({ ...env, REMNAWAVE_WHITE_SQUAD_UUID: config.mainSquadUuid })).toThrow(/must differ/);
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
  const dispatcher = new BillingNoticeSender(database, { sendMessage });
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

it('detects an overdue paid issue independently of worker attempts and queues one notice per order', async () => {
  const order = await start(148);
  consume(await linkFor(order), 'CONFIRMED');
  expect((await billing.operate(order.id, 'recheck')).state).toBe('PAID');
  const paid = await database.client.order.findUniqueOrThrow({ where: { id: order.id } });
  const deadline = paid.appliedAt!.getTime() + 600_000;
  await billing.reportOverdueAccess(new Date(deadline - 1));
  expect(await database.client.billingNotice.count({ where: { orderId: order.id } })).toBe(0);

  await Promise.all([billing.reportOverdueAccess(new Date(deadline)), billing.reportOverdueAccess(new Date(deadline))]);
  expect(await database.client.billingNotice.findMany({ where: { orderId: order.id } }))
    .toMatchObject([{ kind: 'access_unissued', telegramId: 99n }]);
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
      PLAN_PRICE_KOPECKS: '100', DEVICE_PRICE_KOPECKS: '100', BILLING_ADMIN_TELEGRAM_ID: '99', MINIAPP_URL: config.miniappUrl,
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

it('audits both admin actions and preserves an unknown settlement until it is verified', async () => {
  const order = await start(140);
  const link = await linkFor(order);
  const token = 'a'.repeat(43);
  const csrf = 'csrf-fixture';
  await database.client.adminAccount.create({
    data: { login: 'operator-test', passwordHash: 'unused', totpSecret: 'unused', lastStep: 0 },
  });
  await database.client.adminSession.create({
    data: { login: 'operator-test', tokenHash: createHash('sha256').update(token).digest('hex'),
      expiresAt: new Date(Date.now() + 60_000), csrf },
  });
  async function operate(action: string, confirmed = true, supplied = csrf) {
    return fetch(`${await app.getUrl()}/api/admin/orders/${order.id}/${action}`, {
      method: 'POST', headers: {
        Host: admin.host, Origin: admin.origin, 'Content-Type': 'application/json',
        Cookie: `__Host-graphite-admin=${token}`, 'X-CSRF-Token': supplied,
      }, body: JSON.stringify({ confirmed }),
    });
  }
  expect((await operate('close', false)).status).toBe(400);
  expect((await operate('close', true, 'wrong')).status).toBe(403);
  provider.getLink.mockRejectedValueOnce(new PlategaError('unavailable', true));
  const unknown = await operate('close');
  expect(unknown.status).toBe(200);
  expect(await unknown.json()).toEqual({ state: 'UNKNOWN', unavailable: true });
  const stored = await database.client.order.findUniqueOrThrow({ where: { id: order.id } });
  expect(stored.hiddenAt).not.toBeNull();
  expect(stored.nextCheckAt).not.toBeNull();
  expect(link.active).toBe(true);
  link.active = false;
  const rechecked = await operate('recheck');
  expect(rechecked.status).toBe(200);
  expect(await rechecked.json()).toEqual({ state: 'CLOSED', unavailable: false });
  expect(await database.client.billingAudit.findMany({
    where: { orderId: order.id }, orderBy: { createdAt: 'asc' }, select: { actor: true, action: true, result: true },
  })).toEqual([
    { actor: 'operator-test', action: 'close', result: 'UNKNOWN:UNAVAILABLE' },
    { actor: 'operator-test', action: 'recheck', result: 'CLOSED' },
  ]);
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

async function issuedTrial(telegramId: number, expiresAt: Date) {
  expect((await request(telegramId, '/trial')).status).toBe(202);
  const task = await database.client.panelTask.findFirstOrThrow({ where: { telegramId: BigInt(telegramId) } });
  await database.client.$transaction(async (tx) => {
    await tx.panelTask.update({ where: { id: task.id }, data: { state: 'DONE' } });
    await trials.confirm(tx, task.subscriptionId, expiresAt, {
      id: telegramId, subscriptionUrl: 'https://vpn.example.test/main',
    }, BigInt(telegramId), true, new Date());
  });
  return task.subscriptionId;
}

it('holds the paid package alert until access is active and skips an already confirmed package', async () => {
  const telegramId = 149;
  const subscriptionId = await issuedTrial(telegramId, new Date(Date.now() + 60_000));
  expect(await (await request(telegramId)).json()).toMatchObject({ white: { packages: config.whitePackages, canBuy: true } });
  const order: BillingOrder = await (await request(telegramId, '/white-traffic/package')).json();
  consume(await linkFor(order), 'CONFIRMED');
  expect((await billing.operate(order.id, 'recheck')).state).toBe('PAID');
  const paid = await database.client.order.findUniqueOrThrow({ where: { id: order.id } });
  const overdue = new Date(paid.appliedAt!.getTime() + 600_000);

  await billing.reportOverdueAccess(overdue);
  expect(await database.client.billingNotice.count({ where: { orderId: order.id } })).toBe(0);
  await database.client.subscription.update({ where: { id: subscriptionId }, data: { expiresAt: new Date(overdue.getTime() + 60_000) } });
  await database.client.whiteAccess.update({
    where: { subscriptionId }, data: { issuedAt: overdue, nextAttemptAt: null, panelUserId: BigInt(telegramId + 10_000) },
  });
  await billing.reportOverdueAccess(overdue);
  expect(await database.client.billingNotice.count({ where: { orderId: order.id } })).toBe(0);
});

it('shares the invoice slot across products, preserves the package on replacement, and credits both late callbacks once', async () => {
  const telegramId = 121;
  const path = '/white-traffic/package';
  expect((await request(telegramId, path)).status).toBe(409);
  const subscriptionId = await issuedTrial(telegramId, new Date(Date.now() + 60_000));

  const main = await start(telegramId);
  expect(await (await request(telegramId, path)).json()).toMatchObject({ id: main.id, kind: 'SUBSCRIPTION' });
  await request(telegramId, `/orders/${main.id}/cancel`);
  expect((await request(telegramId, path, undefined, { bytes: '42' })).status).toBe(400);
  expect((await request(telegramId, path, undefined, { bytes: 42 })).status).toBe(404);
  const selectedBytes = 100 * trialBytes;
  const first: BillingOrder = await (await request(telegramId, path, undefined, { bytes: selectedBytes, priceKopecks: 1 })).json();
  expect(first).toMatchObject({ amountKopecks: 100, trafficBytes: selectedBytes });
  const firstLink = await linkFor(first);
  const firstPayment = consume(firstLink, 'PENDING');
  const second: BillingOrder = await (await request(telegramId, `/orders/${first.id}/replace`)).json();
  expect(second).toMatchObject({ kind: 'TRAFFIC_PACKAGE', amountKopecks: 100, trafficBytes: selectedBytes });
  expect(await database.client.order.findUniqueOrThrow({ where: { id: first.id } })).toMatchObject({
    trafficBytes: BigInt(selectedBytes), days: 0,
  });
  const secondLink = await linkFor(second);
  const secondPayment = consume(secondLink, 'CONFIRMED');
  await request(telegramId, `/orders/${second.id}/cancel`);
  await database.client.subscription.update({ where: { id: subscriptionId }, data: { expiresAt: new Date(0) } });
  expect((await request(telegramId, path)).status).toBe(409);
  const white = new WhiteAccess(database, whitePanel, whiteSquad);
  whitePanel.provisionWhite.mockClear();
  expect(await white.processNext(trials)).toBe(true);
  expect(whitePanel.provisionWhite).not.toHaveBeenCalled();

  const renewal = await start(telegramId);
  consume(await linkFor(renewal), 'CONFIRMED');
  firstPayment.status = 'CONFIRMED';
  expect((await callback(firstLink, firstPayment)).status).toBe(200);
  expect((await callback(secondLink, secondPayment)).status).toBe(200);
  await Promise.all([processCallbacks(first.id), processCallbacks(second.id), billing.operate(renewal.id, 'recheck')]);
  const pending = await database.client.whiteAccess.findUniqueOrThrow({ where: { subscriptionId } });
  expect(pending.targetBytes).toBe(BigInt(trialBytes + 2 * selectedBytes));
  expect(await white.processNext(trials)).toBe(true);
  expect(whitePanel.provisionWhite).not.toHaveBeenCalled();

  const confirmed = await database.client.subscription.findUniqueOrThrow({ where: { id: subscriptionId } });
  const account = { id: 9121, subscriptionUrl: 'https://vpn.example.test/white' };
  await database.client.$transaction((tx) =>
    trials.confirm(tx, subscriptionId, confirmed.paidUntil!, {
      id: telegramId, subscriptionUrl: 'https://vpn.example.test/main',
    }, BigInt(telegramId), false, new Date()));
  whitePanel.provisionWhite.mockRejectedValueOnce(new Error('Lost panel response')).mockResolvedValue(account);
  const now = new Date();
  expect(await white.processNext(trials, undefined, now)).toBe(true);
  expect(await white.processNext(trials, undefined, new Date(now.getTime() + 6_000))).toBe(true);
  expect(whitePanel.provisionWhite.mock.calls).toEqual([
    [expect.objectContaining({ limitBytes: pending.targetBytes, expiresAt: confirmed.paidUntil, squadUuid: whiteSquad })],
    [expect.objectContaining({ limitBytes: pending.targetBytes, expiresAt: confirmed.paidUntil, squadUuid: whiteSquad })],
  ]);
  const issued = await (await request(telegramId)).json();
  expect(issued).toMatchObject({ white: { status: 'issued', revision: 1 } });
  expect(JSON.stringify(issued)).not.toContain(account.subscriptionUrl);
});

it('caches the authenticated white quota, refreshes after issuance and leaves the rest of the screen usable on failure', async () => {
  const telegramId = 122;
  const subscriptionId = await issuedTrial(telegramId, new Date(Date.now() + 86_400_000));
  const white = new WhiteAccess(database, whitePanel, whiteSquad);
  whitePanel.provisionWhite.mockResolvedValue({ id: 9122, subscriptionUrl: 'https://vpn.example.test/white-122' });
  whitePanel.whiteTraffic.mockReset().mockResolvedValue({ limitBytes: trialBytes, usedBytes: trialBytes + 1 });
  expect(await white.processNext(trials)).toBe(true);
  const results = await Promise.all(Array.from({ length: 3 }, () => request(telegramId, '/white-traffic')));
  for (const result of results) {
    expect(result.headers.get('cache-control')).toBe('no-store');
    expect(await result.json()).toEqual({ quota: { limitBytes: trialBytes, remainingBytes: 0 } });
  }
  expect(whitePanel.whiteTraffic).toHaveBeenCalledTimes(1);
  expect(await (await request(123, '/white-traffic')).json()).toEqual({ quota: null });
  expect(whitePanel.whiteTraffic).toHaveBeenCalledTimes(1);

  const order: BillingOrder = await (await request(telegramId, '/white-traffic/package')).json();
  consume(await linkFor(order), 'CONFIRMED');
  expect((await billing.operate(order.id, 'recheck')).state).toBe('PAID');
  expect(await (await request(telegramId)).json()).toMatchObject({
    billing: { order: null, result: { id: order.id, paymentConfirmed: true, fulfillment: 'pending' } },
  });
  await white.processNext(trials);
  whitePanel.whiteTraffic.mockRejectedValueOnce(new Error('Panel offline'));
  expect(await (await request(telegramId, '/white-traffic')).json()).toEqual({ quota: null });
  expect(whitePanel.whiteTraffic).toHaveBeenCalledTimes(2);
  expect(await (await request(telegramId)).json()).toMatchObject({
    access: { status: 'issued' }, white: { status: 'issued', canBuy: true, revision: 2 },
    billing: { order: null, result: { id: order.id, paymentConfirmed: true, fulfillment: 'issued' } },
  });
  expect(await database.client.whiteAccess.findUniqueOrThrow({ where: { subscriptionId } })).toMatchObject({
    targetBytes: BigInt(trialBytes + packageBytes),
  });
});

it('moves reminders to the confirmed renewal date and sends each threshold once', async () => {
  const telegramId = 124;
  const now = new Date();
  const day = 86_400_000;
  const oldExpiry = new Date(now.getTime() + 3 * day);
  const subscriptionId = await issuedTrial(telegramId, oldExpiry);
  const expiresAt = new Date(now.getTime() + 4 * day);
  await database.client.$transaction((tx) =>
    trials.confirm(tx, subscriptionId, expiresAt, { id: telegramId, subscriptionUrl: 'https://vpn.example.test/main' },
      BigInt(telegramId), false, now));
  const deliver = vi.fn().mockResolvedValue(undefined);
  const reminders = new SubscriptionReminders(database, trials, { sendMessage: deliver }, config.miniappUrl);
  const restarted = new SubscriptionReminders(database, trials, { sendMessage: deliver }, config.miniappUrl);
  for (const days of [1, 3]) {
    const due = new Date(now.getTime() + days * day);
    while (await reminders.processNext(due)) { /* Drain other users' due reminders. */ }
    expect(await restarted.processNext(due)).toBe(false);
  }
  expect(deliver.mock.calls.filter(([id]) => id === String(telegramId)).map(([, message]) => message))
    .toEqual([expect.stringContaining('3 дней'), expect.stringContaining('1 день')]);
  expect(await database.client.subscriptionReminder.findMany({
    where: { subscriptionId }, orderBy: [{ expiresAt: 'asc' }, { days: 'desc' }],
  })).toMatchObject([
    { days: 1, state: 'SKIPPED' }, { days: 3, state: 'SENT' }, { days: 1, state: 'SENT' },
  ]);
  expect(await (await request(telegramId, '/history')).json()).toMatchObject({
    reminders: [
      { days: 1, expiresAt: expiresAt.toISOString(), sentAt: expect.any(String) },
      { days: 3, expiresAt: expiresAt.toISOString(), sentAt: expect.any(String) },
    ],
  });
  expect(await (await request(322, '/history')).json()).toEqual({ payments: [], reminders: [] });
});

it('retries a rejected reminder, skips blocked recipients, and leaves uncertain delivery claimed after restart', async () => {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 60_000);
  const blocked = await issuedTrial(125, expiresAt);
  const uncertain = await issuedTrial(126, expiresAt);
  const deliver = vi.fn<Api['sendMessage']>(async (id) => {
    if (String(id) === '125') {
      const retried = deliver.mock.calls.filter(([recipient]) => recipient === id).length > 1;
      throw new GrammyError('sendMessage failed',
        retried ? { ok: false, error_code: 403, description: 'blocked' } :
          { ok: false, error_code: 429, description: 'rate limited', parameters: { retry_after: 2 } },
        'sendMessage', {});
    }
    if (String(id) === '126') throw new Error('Connection lost after dispatch');
    return { message_id: 1, date: 0, chat: { id: Number(id), type: 'private', first_name: 'Fixture' }, text: 'Fixture' };
  });
  const reminders = new SubscriptionReminders(database, trials, { sendMessage: deliver }, config.miniappUrl);
  const restarted = new SubscriptionReminders(database, trials, { sendMessage: deliver }, config.miniappUrl);
  while (await reminders.processNext(now)) { /* Drain scheduled reminders. */ }
  expect(await database.client.subscriptionReminder.findFirst({ where: { subscriptionId: blocked } }))
    .toMatchObject({ state: 'PENDING' });
  while (await restarted.processNext(new Date(now.getTime() + 4_000))) { /* Drain the retry. */ }
  expect(await database.client.subscriptionReminder.findFirst({ where: { subscriptionId: blocked } }))
    .toMatchObject({ state: 'BLOCKED' });
  expect(await database.client.subscriptionReminder.findFirst({ where: { subscriptionId: uncertain } }))
    .toMatchObject({ state: 'UNKNOWN' });
  expect(deliver.mock.calls.filter(([id]) => id === '125' || id === '126').map(([id]) => id).sort())
    .toEqual(['125', '125', '126']);
});

const utcDay = 86_400_000;

async function issuePaidDevices(telegramId: number, limit: number, expiresAt: Date) {
  const subscriptionId = await issuedTrial(telegramId, expiresAt);
  await database.client.subscription.update({
    where: { id: subscriptionId }, data: { paidUntil: expiresAt, deviceLimit: limit, confirmedDeviceLimit: limit },
  });
  await database.client.panelTask.update({ where: { subscriptionId }, data: { expiresAt } });
  return subscriptionId;
}

async function addon(telegramId: number, quantity: number): Promise<BillingOrder> {
  const response = await request(telegramId, '/devices/purchase', undefined, { quantity });
  expect(response.status).toBe(200);
  return response.json();
}

async function confirmDeviceOrder(order: BillingOrder) {
  const link = await linkFor(order);
  const payment = consume(link, 'CONFIRMED');
  expect((await callback(link, payment)).status).toBe(200);
  expect((await callback(link, payment)).status).toBe(200);
  await processCallbacks(order.id);
  return database.client.order.findUniqueOrThrow({ where: { id: order.id } });
}

it('rejects device purchases during a trial and rejects invalid quantities at the boundary', async () => {
  await issuedTrial(141, new Date(Date.now() + utcDay));
  expect((await request(141, '/devices/purchase', undefined, { quantity: 1 })).status).toBe(409);
  expect((await request(141, '/devices/purchase', undefined, { quantity: 1.5 })).status).toBe(400);
});

it.each(['old-first', 'new-first'])('applies two distinct addon payments up to the cap and converts overflow (%s)', async (sequence) => {
  const telegramId = sequence === 'old-first' ? 142 : 143;
  const expiry = new Date(Date.now() + 30 * utcDay);
  const id = await issuePaidDevices(telegramId, 8, expiry);
  const old = await addon(telegramId, 2);
  expect(old).toMatchObject({ kind: 'DEVICE_ADDON', amountKopecks: 200 });
  await request(telegramId, `/orders/${old.id}/cancel`);
  const newer = await addon(telegramId, 1);
  const [first, second] = sequence === 'old-first' ? [old, newer] : [newer, old];
  expect((await confirmDeviceOrder(first)).state).toBe('PAID');
  const late = await confirmDeviceOrder(second);
  expect(late.state).toBe('PAID');
  const subscription = await database.client.subscription.findUniqueOrThrow({ where: { id } });
  expect(subscription.deviceLimit).toBe(10);
  expect(subscription.paidUntil).toEqual(new Date(expiry.getTime() + 4 * utcDay));
  expect(await database.client.billingNotice.count({ where: { orderId: { in: [old.id, newer.id] } } })).toBe(0);
});

it('converts an expired addon into days and leaves unused device capacity intact', async () => {
  const telegramId = 144;
  const id = await issuePaidDevices(telegramId, 5, new Date(Date.now() + utcDay));
  const order = await addon(telegramId, 1);
  const expired = new Date(Date.now() - utcDay);
  await database.client.order.update({ where: { id: order.id }, data: { deviceTermEndsAt: expired } });
  await database.client.subscription.update({ where: { id }, data: { paidUntil: expired, expiresAt: expired } });
  const result = await confirmDeviceOrder(order);
  const subscription = await database.client.subscription.findUniqueOrThrow({ where: { id } });
  expect(subscription.deviceLimit).toBe(5);
  expect(subscription.paidUntil?.getTime()).toBe(result.appliedAt!.getTime() + 10 * utcDay);
});

it('recalculates the days on a late renewal when an addon has changed the limit', async () => {
  const telegramId = 145;
  const expiry = new Date(Date.now() + utcDay);
  const id = await issuePaidDevices(telegramId, 3, expiry);
  const oldRenewal = await start(telegramId);
  await request(telegramId, `/orders/${oldRenewal.id}/cancel`);
  await confirmDeviceOrder(await addon(telegramId, 1));
  await confirmDeviceOrder(oldRenewal);
  expect(await database.client.subscription.findUniqueOrThrow({ where: { id } })).toMatchObject({
    deviceLimit: 4, paidUntil: new Date(expiry.getTime() + 15 * utcDay),
  });
});

it('keeps the paid limit until the renewal starts and only resets the main account', async () => {
  const telegramId = 146;
  const expiry = new Date(Date.now() + utcDay);
  const id = await issuePaidDevices(telegramId, 5, expiry);
  const reduce = (limit: number | null) => request(telegramId, '/devices/reduction', undefined, { limit });
  expect((await reduce(4)).status).toBe(200);
  expect((await reduce(null)).status).toBe(200);
  expect((await reduce(3)).status).toBe(200);
  const renewal = await start(telegramId);
  expect(renewal.amountKopecks).toBe(100);
  await confirmDeviceOrder(renewal);
  const subscription = await database.client.subscription.findUniqueOrThrow({ where: { id } });
  expect(subscription).toMatchObject({ deviceLimit: 5, paidUntil: new Date(expiry.getTime() + 30 * utcDay) });
  expect(await database.client.deviceChange.findFirst({ where: { subscriptionId: id } }))
    .toMatchObject({ deviceLimit: 3, effectiveAt: expiry });
  await database.client.whiteAccess.update({
    where: { subscriptionId: id }, data: { panelUserId: 9146n, deviceLimit: 5, nextAttemptAt: null },
  });

  const mainPanel = {
    findTrial: vi.fn(), createTrial: vi.fn(), resetDevices: vi.fn().mockResolvedValue(undefined),
    provisionPaid: vi.fn().mockResolvedValue({ id: telegramId, subscriptionUrl: 'https://vpn.example.test/main' }),
  };
  const mainWorker = new TrialWorker(database, tasks, trials, mainPanel);
  await trials.advanceDeviceChanges(new Date(expiry.getTime() - 1));
  expect(await database.client.subscription.findUniqueOrThrow({ where: { id } })).toMatchObject({ deviceLimit: 5 });
  await trials.advanceDeviceChanges(expiry);
  await database.client.panelTask.update({ where: { subscriptionId: id }, data: { nextAttemptAt: new Date(0) } });
  expect(await mainWorker.processNext(expiry)).toBe(true);
  expect(mainPanel.provisionPaid).toHaveBeenCalledWith(expect.objectContaining({ subscriptionId: id }), BigInt(telegramId), 3);
  expect(mainPanel.resetDevices).toHaveBeenCalledExactlyOnceWith(telegramId);

  const white = new WhiteAccess(database, {
    provisionWhite: vi.fn().mockResolvedValue({ id: 9146, subscriptionUrl: 'https://vpn.example.test/white' }),
    whiteTraffic: vi.fn(),
  }, whiteSquad);
  await database.client.whiteAccess.update({ where: { subscriptionId: id }, data: { nextAttemptAt: new Date(0) } });
  expect(await white.processNext(trials, undefined, expiry)).toBe(true);
  expect(await database.client.whiteAccess.findUniqueOrThrow({ where: { subscriptionId: id } }))
    .toMatchObject({ deviceLimit: 0, nextAttemptAt: null });
  expect(mainPanel.resetDevices).toHaveBeenCalledTimes(1);
});

it('preserves both a manual grant and a confirmed renewal when they contend for the user lock', async () => {
  const telegramId = 39_141;
  const expiry = new Date(Date.now() + 86_400_000);
  const subscriptionId = await issuedTrial(telegramId, expiry);
  const order = await start(telegramId);
  const link = await linkFor(order);
  const payment = consume(link, 'CONFIRMED');
  expect((await callback(link, payment)).ok).toBe(true);
  const { userId } = await database.client.subscription.findUniqueOrThrow({ where: { id: subscriptionId } });

  let releasePayment: () => void = () => {};
  let enteredPayment: () => void = () => {};
  const entered = new Promise<void>((resolve) => { enteredPayment = resolve; });
  const held = new Promise<void>((resolve) => { releasePayment = resolve; });
  provider.transaction.mockImplementationOnce(async () => {
    enteredPayment();
    await held;
    return payment;
  });
  const processing = processCallbacks(order.id);
  await entered;
  const grant = database.client.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${userId}::text, 0))`;
    return trials.grantDays(tx, userId, telegramId, config.mainSquadUuid, new Date(), 2);
  });
  releasePayment();
  await Promise.all([processing, grant]);
  expect(await database.client.subscription.findUniqueOrThrow({ where: { id: subscriptionId } })).toMatchObject({
    paidUntil: new Date(expiry.getTime() + 32 * 86_400_000), expiresAt: expiry,
  });
});

it('keeps the first paid renewal at the base price and upgrades the confirmed trial slot on the same link', async () => {
  const id = 170;
  const trialEnd = new Date(Date.now() + utcDay);
  const subscriptionId = await issuedTrial(id, trialEnd);
  const initial: MiniappStatus = await (await request(id)).json();
  expect(initial.billing?.devices).toMatchObject({ limit: 1, renewalDevices: 3, offers: [] });
  const order = await start(id);
  expect(order.amountKopecks).toBe(config.priceKopecks);
  await confirmDeviceOrder(order);
  const saved = await database.client.subscription.findUniqueOrThrow({ where: { id: subscriptionId } });
  expect(saved).toMatchObject({ paidUntil: new Date(trialEnd.getTime() + 30 * utcDay), deviceLimit: 3, confirmedDeviceLimit: 1 });
  expect((await (await request(id)).json()).access).toEqual(initial.access);
  const panel = {
    findTrial: vi.fn(), createTrial: vi.fn(),
    provisionPaid: vi.fn().mockResolvedValue({ id, subscriptionUrl: 'https://vpn.example.test/main' }),
  };
  const renewalTasks = new PanelTasks(database);
  vi.spyOn(renewalTasks, 'next').mockResolvedValueOnce(await database.client.panelTask.findUniqueOrThrow({ where: { subscriptionId } }));
  const worker = new TrialWorker(database, renewalTasks, trials, panel);
  expect(await worker.processNext(new Date())).toBe(true);
  expect(panel.provisionPaid).toHaveBeenCalledWith(expect.objectContaining({ subscriptionId }), BigInt(id), 3);
  const renewed: MiniappStatus = await (await request(id)).json();
  expect(renewed.access).toMatchObject({
    ...initial.access, status: 'issued', paid: true, expiresAt: saved.paidUntil!.toISOString(),
  });
  expect(await database.client.whiteAccess.findUnique({ where: { subscriptionId } })).toMatchObject({ targetBytes: BigInt(trialBytes) });
});

it('does not expect white provisioning after a paid purchase without trial or traffic', async () => {
  const telegramId = 172;
  const order = await start(telegramId);
  const applied = await confirmDeviceOrder(order);
  expect(applied).toMatchObject({ state: 'PAID', accessExpiresAt: expect.any(Date) });
  expect(await (await request(telegramId)).json()).toMatchObject({
    billing: { result: { id: order.id, paymentConfirmed: true, fulfillment: 'pending' } },
  });
  const subscription = await database.client.subscription.findUniqueOrThrow({ where: { userId: applied.userId } });
  await Promise.all(Array.from({ length: 2 }, () => database.client.$transaction((tx) => trials.confirm(tx,
    subscription.id, applied.accessExpiresAt!, { id: telegramId, subscriptionUrl: 'https://vpn.example.test/main' },
    BigInt(telegramId), false, new Date()))));
  const first: MiniappStatus = await (await request(telegramId)).json();
  expect(first).toMatchObject({ access: { status: 'issued', paid: true }, white: { status: 'unissued', canBuy: true } });
  expect(first.billing?.result).toMatchObject({ id: order.id, paymentConfirmed: true, fulfillment: 'issued' });
  expect(await database.client.whiteAccess.findUnique({ where: { subscriptionId: subscription.id } })).toBeNull();
  await billing.reportOverdueAccess(new Date(Date.now() + 660_000));
  expect(await database.client.billingNotice.findFirst({ where: { orderId: order.id } })).toBeNull();
});

it('serves a single profile URL, keeps known zero white quota distinct from failure and alerts once per white incident', async () => {
  const telegramId = 171;
  const expiry = new Date(Date.now() + utcDay);
  const subscriptionId = await issuePaidDevices(telegramId, 3, expiry);
  const status: MiniappStatus = await (await request(telegramId)).json();
  if (status.access.status !== 'issued') throw new Error('Expected issued subscription');
  const publicUrl = new URL(status.access.subscriptionUrl);
  const source = '/api/vpn/sub/';
  expect(publicUrl.origin).toBe('https://subs.example.test');
  expect(publicUrl.pathname).toMatch(/^\/api\/vpn\/sub\/[\w-]{43}$/);
  const appUrl = await app.getUrl();
  const download = (path = publicUrl.pathname, host = publicUrl.host, method = 'GET') => new Promise<Response>((resolve, reject) => {
    const request = httpRequest(`${appUrl}${path}`, { method, headers: { Host: host, 'User-Agent': 'Happ/4.8.17', 'X-Hwid': 'fixture-hwid' } }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (part: string) => { body += part; });
      response.on('error', reject);
      response.on('end', () => resolve(new Response(body, {
        status: response.statusCode, headers: Object.entries(response.headers).flatMap(([name, value]) =>
          value === undefined ? [] : [[name, String(value)]]),
      })));
    });
    request.on('error', reject);
    request.end();
  });
  const mainProfile = { remarks: 'Main', outbounds: [{ protocol: 'vless' }] };
  const whiteProfile = { remarks: 'White', outbounds: [{ protocol: 'vless' }] };
  const response = (profiles: typeof mainProfile[]) => ({
    kind: 'profiles' as const, format: 'xray-json' as const, profiles,
    headers: new Headers({ 'profile-title': 'Graphite test', 'x-hwid-active': 'true' }),
  });
  publicPanel.fetchProfile.mockReset().mockResolvedValue(response([mainProfile]));
  expect((await download(source + 'A'.repeat(43))).status).toBe(404);
  expect((await download(publicUrl.pathname, 'other.example.test')).status).toBe(404);
  expect((await download(publicUrl.pathname, publicUrl.host, 'HEAD')).status).toBe(405);
  expect(publicPanel.fetchProfile).not.toHaveBeenCalled();

  const ordinary = await download();
  expect(ordinary.status).toBe(200);
  expect(ordinary.headers.get('cache-control')).toBe('no-store');
  expect(ordinary.headers.get('profile-title')).toBe('Graphite test');
  expect(ordinary.headers.get('subscription-userinfo')).toContain(`expire=${Math.floor(expiry.getTime() / 1_000)}`);
  expect(await ordinary.json()).toEqual([mainProfile]);

  const whiteUrl = 'https://vpn.example.test/white';
  await database.client.whiteAccess.update({ where: { subscriptionId }, data: {
    issuedAt: new Date(), expiresAt: expiry, deviceLimit: 0, subscriptionUrl: whiteUrl, panelUserId: 99_171n, nextAttemptAt: null,
  } });
  publicPanel.fetchProfile.mockImplementation(async (url) => response(url === whiteUrl ? [whiteProfile] : [mainProfile]));
  whitePanel.whiteTraffic.mockResolvedValue({ limitBytes: trialBytes, usedBytes: trialBytes });
  expect(await (await download()).json()).toEqual([mainProfile]);
  whitePanel.whiteTraffic.mockResolvedValue({ limitBytes: trialBytes, usedBytes: 0 });
  expect(await (await download()).json()).toEqual([mainProfile, whiteProfile]);
  expect(publicPanel.fetchProfile).toHaveBeenLastCalledWith(whiteUrl, expect.not.objectContaining({ 'x-hwid': 'fixture-hwid' }));

  publicPanel.fetchProfile.mockImplementation(async (url) => url === whiteUrl
    ? { kind: 'denied', status: 200, headers: new Headers({ 'x-hwid-max-devices-reached': 'true' }) } : response([mainProfile]));
  for (let attempt = 0; attempt < 4; attempt++) {
    const failed = await download();
    expect(failed.status).toBe(503);
    expect(await failed.text()).toBe('');
  }
  const alert = { where: { text: { contains: `Telegram ID: ${telegramId}` } } };
  expect(await database.client.adminNotification.count(alert)).toBe(1);

  publicPanel.fetchProfile.mockResolvedValue({ kind: 'denied', status: 200, headers: new Headers({ 'x-hwid-max-devices-reached': 'true' }) });
  publicPanel.fetchProfile.mockClear();
  const denied = await download();
  expect(denied.status).toBe(403);
  expect(denied.headers.get('x-hwid-max-devices-reached')).toBe('true');
  expect(denied.headers.get('content-type')).toContain('text/plain');
  expect(await denied.text()).toBe('Лимит устройств исчерпан.');
  expect(publicPanel.fetchProfile).toHaveBeenCalledTimes(1);

  const remarkBody = 'fixture-panel-remark';
  publicPanel.fetchProfile.mockReset().mockResolvedValue({ kind: 'denied', status: 200, remarkBody,
    headers: new Headers({ 'x-hwid-max-devices-reached': 'true', 'content-type': 'text/plain; charset=utf-8' }) });
  const note = await download();
  expect(note.status).toBe(200);
  expect(note.headers.get('x-hwid-max-devices-reached')).toBe('true');
  expect(await note.text()).toBe(remarkBody);
  expect(publicPanel.fetchProfile).toHaveBeenCalledTimes(1);

  publicPanel.fetchProfile.mockResolvedValue({ kind: 'unsupported', headers: new Headers() });
  const unsupported = await download();
  expect(unsupported.status).toBe(406);
  expect(await unsupported.text()).toBe('');

  publicPanel.fetchProfile.mockResolvedValue(response([mainProfile]));
  whitePanel.whiteTraffic.mockResolvedValue({ limitBytes: trialBytes, usedBytes: trialBytes });
  await download();
  expect(await database.client.whiteAccess.findUnique({ where: { subscriptionId }, select: { deliveryFailures: true } }))
    .toEqual({ deliveryFailures: 0 });
  await database.client.subscription.update({ where: { id: subscriptionId }, data: { expiresAt: new Date() } });
  expect((await download()).status).toBe(404);
  const otherToken = source + 'B'.repeat(43);
  for (let attempt = 0; attempt < 20; attempt++) expect((await download(otherToken)).status).toBe(404);
  const limited = await download(otherToken);
  expect(limited.status).toBe(429);
  expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
});

it('quotes and charges one ruble near expiry, then waits for device provisioning', async () => {
  const telegramId = 173;
  const expiry = new Date(Date.now() + 60_000);
  const subscriptionId = await issuePaidDevices(telegramId, 3, expiry);
  expect(await (await request(telegramId)).json()).toMatchObject({
    billing: { devices: { offers: expect.arrayContaining([{ quantity: 1, amountKopecks: 100, renewalKopecks: 200 }]) } },
  });
  const order = await addon(telegramId, 1);
  expect(order.amountKopecks).toBe(100);
  await confirmDeviceOrder(order);
  expect(await (await request(telegramId)).json()).toMatchObject({
    billing: { result: { id: order.id, paymentConfirmed: true, fulfillment: 'pending' } },
  });
  await database.client.$transaction((tx) => trials.confirm(tx, subscriptionId, expiry,
    { id: telegramId, subscriptionUrl: 'https://vpn.example.test/main' }, BigInt(telegramId), false, new Date(),
    { limit: 4, resetRevision: 0 }));
  expect(await (await request(telegramId)).json()).toMatchObject({
    billing: { priceKopecks: 200, result: { id: order.id, paymentConfirmed: true, fulfillment: 'issued' } },
  });
});

it('keeps onboarding and purchase history private to the Telegram account', async () => {
  const owner = 320;
  const other = 321;
  const url = `${await app.getUrl()}/api/miniapp`;
  expect((await fetch(`${url}/history`)).status).toBe(401);
  expect((await fetch(`${url}/onboarding/complete`, { method: 'POST' })).status).toBe(401);
  expect(await (await request(owner, '?onboarding=1')).json()).toMatchObject({ onboardingDone: false });
  const completed = await Promise.all([request(owner, '/onboarding/complete'), request(owner, '/onboarding/complete')]);
  for (const response of completed) expect(await response.json()).toEqual({ onboardingDone: true });
  const freshSession = Math.floor(Date.now() / 1000) - 1;
  expect(await (await request(owner, '?onboarding=1', freshSession)).json()).toMatchObject({ onboardingDone: true });
  expect(await (await request(other, '?onboarding=1')).json()).toMatchObject({ onboardingDone: false });

  const order = await start(owner);
  const history = await request(owner, '/history');
  expect(history.headers.get('cache-control')).toBe('no-store');
  const before = await history.json();
  expect(before).toMatchObject({ payments: [
    { id: order.id, paymentConfirmed: false, fulfillment: null, amountKopecks: order.amountKopecks },
  ], reminders: [] });
  expect(before.payments[0]).not.toHaveProperty('url');

  consume(await linkFor(order), 'CONFIRMED');
  expect((await billing.operate(order.id, 'recheck')).state).toBe('PAID');
  expect(await (await request(owner, '/history')).json()).toMatchObject({
    payments: [{ id: order.id, paymentConfirmed: true, fulfillment: 'pending' }],
  });
  expect(await (await request(other, '/history')).json()).toEqual({ payments: [], reminders: [] });
});
