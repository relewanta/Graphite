import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { readDatabaseUrl } from '../src/env.js';
import type { TrialStatus } from '@graphite/shared';
import type { PanelAccount } from '../src/panel/remnawave.js';

const dist = '../dist/';
const { createApp }: typeof import('../src/app.module.js') = await import(dist + 'app.module.js');
const { DatabaseService }: typeof import('../src/database.service.js') = await import(dist + 'database.service.js');
const { UsersService }: typeof import('../src/users/users.service.js') = await import(dist + 'users/users.service.js');
const { WhiteAccess }: typeof import('../src/panel/white-access.js') = await import(dist + 'panel/white-access.js');
const { AccessOperations }: typeof import('../src/subscriptions/access-operations.js') = await import(dist + 'subscriptions/access-operations.js');
const { PanelTasks }: typeof import('../src/panel/panel-tasks.js') = await import(dist + 'panel/panel-tasks.js');
const { TrialsService }: typeof import('../src/subscriptions/trials.service.js') = await import(dist + 'subscriptions/trials.service.js');
const { TrialWorker }: typeof import('../src/subscriptions/trial-worker.js') = await import(dist + 'subscriptions/trial-worker.js');

const botToken = 'test-bot-token';
const mainSquadUuid = '56e53ade-2182-46cf-a3af-5b1887d7e276';
const subscriptionUrl = 'https://vpn.example.test/sub/test';
const subscriptionOrigin = 'https://subs.example.test';
const schema = `graphite_test_${randomUUID().replaceAll('-', '')}`;
let app: Awaited<ReturnType<typeof createApp>>;
let database: InstanceType<typeof DatabaseService>;
let worker: InstanceType<typeof TrialWorker>;
let account: PanelAccount | null = null;
const devicesPanel = {
  devices: vi.fn<NonNullable<ConstructorParameters<typeof AccessOperations>[2]>['devices']>(),
  detachDevice: vi.fn<NonNullable<ConstructorParameters<typeof AccessOperations>[2]>['detachDevice']>(),
  connectionAccount: vi.fn<NonNullable<ConstructorParameters<typeof AccessOperations>[2]>['connectionAccount']>(),
  rotateConnection: vi.fn<NonNullable<ConstructorParameters<typeof AccessOperations>[2]>['rotateConnection']>(),
  resetDevices: vi.fn<NonNullable<ConstructorParameters<typeof AccessOperations>[2]>['resetDevices']>(),
};
const publicPanel = { fetchProfile: vi.fn<import('../src/panel/subscription-client.js').PanelSubscriptionClient['fetchProfile']>() };
const deviceKey = 'fixture-device-key';

const findTrial = vi.fn(async () => account);
const createTrial = vi.fn(async (trial: NonNullable<Awaited<ReturnType<InstanceType<typeof PanelTasks>['claim']>>>) => {
  account = { id: 123, subscriptionUrl };
  throw new Error(`Simulated lost response after creating ${trial.username}`);
});

beforeAll(async () => {
  const url = new URL(readDatabaseUrl(process.env));
  url.searchParams.set('schema', schema);
  execFileSync('pnpm', ['--filter', '@graphite/api', 'db:migrate:deploy'], {
    cwd: fileURLToPath(new URL('../../../', import.meta.url)),
    env: { ...process.env, DATABASE_URL: url.toString() },
    stdio: 'pipe',
  });
  database = new DatabaseService(url.toString());
  const tasks = new PanelTasks(database);
  const trials = new TrialsService(database, tasks);
  worker = new TrialWorker(database, tasks, trials, { findTrial, createTrial });
  app = await createApp(url.toString(), { botToken, mainSquadUuid, subscriptionOrigin }, null, undefined, undefined, null,
    publicPanel, { panel: devicesPanel, deviceKey });
  await app.listen(0, '127.0.0.1');
}, 30_000);

afterAll(async () => {
  await app?.close();
  if (database) {
    // The schema name is generated here and used only by this test run.
    await database.client.$executeRawUnsafe(`DROP SCHEMA "${schema}" CASCADE`);
    await database.onApplicationShutdown();
  }
});

function initData(id: number, timestamp = Math.floor(Date.now() / 1000)): string {
  const params = new URLSearchParams({
    user: JSON.stringify({ id, first_name: 'Тест' }),
    auth_date: String(timestamp),
  });
  const message = [...params.entries()].sort().map(([key, value]) => `${key}=${value}`).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
  params.set('hash', createHmac('sha256', secret).update(message).digest('hex'));
  return params.toString();
}

async function request(data?: string, method: 'GET' | 'POST' = 'GET'): Promise<Response> {
  const suffix = method === 'POST' ? '/trial' : '';
  return fetch(`${await app.getUrl()}/api/miniapp${suffix}`, {
    method,
    headers: data ? { Authorization: `tma ${data}` } : {},
  });
}

it('rejects missing, forged, duplicate and expired Telegram initData on both routes', async () => {
  const stale = Math.floor(Date.now() / 1000) - 7_200;
  for (const data of [
    undefined, initData(10).replace('%22id%22%3A10', '%22id%22%3A11'),
    `${initData(10)}&auth_date=1`, initData(10, stale),
  ]) {
    expect((await request(data)).status).toBe(401);
    expect((await request(data, 'POST')).status).toBe(401);
  }
});

it('reserves one trial, reconciles a lost response and returns the key only to its owner', async () => {
  const owner = initData(42);
  expect(await (await request(owner)).json()).toEqual({ status: 'available', deviceLimit: 1 });
  const concurrent = await Promise.all([request(owner, 'POST'), request(owner, 'POST')]);
  expect(concurrent.map((response) => response.status)).toEqual([202, 202]);
  expect(await Promise.all(concurrent.map((response) => response.json()))).toEqual([
    { status: 'pending' }, { status: 'pending' },
  ]);
  expect(await database.client.subscription.count()).toBe(1);
  expect(await database.client.panelTask.count()).toBe(1);

  const started = new Date();
  expect(await worker.processNext(started)).toBe(true);
  expect(await (await request(owner)).json()).toEqual({ status: 'pending' });
  expect(await worker.processNext(new Date(started.getTime() + 10_000))).toBe(true);
  expect(createTrial).toHaveBeenCalledTimes(1);
  const issued = await request(owner);
  expect(issued.headers.get('cache-control')).toBe('no-store');
  const status: TrialStatus = await issued.json();
  const saved = await database.client.subscription.findFirstOrThrow();
  expect(saved).toMatchObject({ deviceLimit: 1, confirmedDeviceLimit: 1, subscriptionUrl });
  expect(status).toEqual({
    status: 'issued',
    expiresAt: new Date(started.getTime() + 72 * 3_600_000).toISOString(),
    subscriptionUrl: `${subscriptionOrigin}/api/vpn/sub/${saved.publicToken}`,
  });
  expect(saved.publicToken).toMatch(/^[\w-]{43}$/);
  expect(await (await request(initData(43))).json()).toEqual({ status: 'available', deviceLimit: 1 });

  await database.client.subscription.updateMany({ data: { expiresAt: new Date(0) } });
  const repeat = await request(owner, 'POST');
  expect(repeat.status).toBe(200);
  expect(await repeat.json()).toEqual({ status: 'expired', expiresAt: new Date(0).toISOString() });
  expect(await database.client.panelTask.count()).toBe(1);
});

async function issueAccess(telegramId: number) {
  const userId = await new UsersService(database).ensureTelegramUser(telegramId);
  const expiresAt = new Date(Date.now() + 60_000);
  const publicToken = randomBytes(32).toString('base64url');
  return database.client.subscription.create({ data: {
    userId, state: 'ISSUED', expiresAt, panelUserId: BigInt(telegramId), subscriptionUrl, publicToken,
    confirmedDeviceLimit: 1,
    task: { create: { username: `test_${telegramId}`, telegramId, mainSquadUuid, state: 'DONE' } },
  } });
}

async function accessRequest(telegramId: number, path: string, method = 'GET', body?: object) {
  return fetch(`${await app.getUrl()}/api/miniapp${path}`, {
    method,
    headers: { Authorization: `tma ${initData(telegramId)}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body && JSON.stringify(body),
  });
}

async function publicStatus(token: string | null) {
  const url = await app.getUrl();
  return new Promise<number | undefined>((resolve, reject) => {
    const request = httpRequest(`${url}/api/vpn/sub/${token}`, { headers: { Host: new URL(subscriptionOrigin).host } }, (response) => {
      response.resume();
      response.on('end', () => resolve(response.statusCode));
    });
    request.on('error', reject);
    request.end();
  });
}

const fixtureDevice = {
  userId: 60, hwid: 'fixture-hardware-id', createdAt: new Date(), updatedAt: new Date(),
  requestIp: null, deviceModel: 'Phone', platform: 'Android', osVersion: null, userAgent: 'Happ',
};

function operations() {
  return new AccessOperations(database, new WhiteAccess(database), devicesPanel, deviceKey);
}

it('lists only confirmed access devices, rejects foreign handles and enforces the rolling unlink limit', async () => {
  const owner = 60;
  const subscription = await issueAccess(owner);
  await issueAccess(61);
  let attached = { ...fixtureDevice };
  devicesPanel.devices.mockResolvedValueOnce([]);
  expect(await (await accessRequest(owner, '/devices')).json()).toEqual({ limit: 1, devices: [] });
  devicesPanel.devices.mockRejectedValueOnce(new Error('Unavailable'));
  expect((await accessRequest(owner, '/devices')).status).toBe(503);
  devicesPanel.devices.mockImplementation(async () => [attached]);
  devicesPanel.detachDevice.mockResolvedValue(undefined);
  for (let attempt = 0; attempt < 4; attempt++) {
    const listed = await (await accessRequest(owner, '/devices')).json();
    expect(listed).toMatchObject({ limit: 1, devices: [{ model: 'Phone', platform: 'Android' }] });
    expect(JSON.stringify(listed)).not.toContain(attached.hwid);
    const id = randomUUID();
    const path = `/devices/${listed.devices[0].id}/detach/${id}`;
    expect((await accessRequest(61, path, 'POST')).status).toBe(404);
    const accepted = await accessRequest(owner, path, 'POST');
    if (attempt === 3) {
      expect(accepted.status).toBe(429);
      const first = await database.client.accessOperation.findFirstOrThrow({
        where: { subscriptionId: subscription.id }, orderBy: { createdAt: 'asc' },
      });
      expect(await accepted.json()).toMatchObject({ retryAt: new Date(first.createdAt.getTime() + 86_400_000).toISOString() });
      await database.client.accessOperation.update({ where: { id: first.id }, data: { createdAt: new Date(Date.now() - 86_400_001) } });
      expect((await accessRequest(owner, path, 'POST')).status).toBe(202);
      expect(await operations().processNext()).toBe(true);
      break;
    }
    expect(accepted.status).toBe(202);
    expect(await accepted.json()).toEqual({ id, kind: 'detach', status: 'pending' });
    expect(await (await accessRequest(owner, path, 'POST')).json()).toMatchObject({ id });
    expect(await operations().processNext()).toBe(true);
    expect(await (await accessRequest(owner, path, 'POST')).json()).toMatchObject({ id, status: 'completed' });
    expect((await accessRequest(61, `/access-operations/${id}`)).status).toBe(404);
    attached = { ...fixtureDevice, createdAt: new Date(attached.createdAt.getTime() + 1_000) };
  }
  expect(devicesPanel.detachDevice).toHaveBeenCalledTimes(4);
  expect(await database.client.subscription.findUnique({ where: { id: subscription.id } }))
    .toMatchObject({ publicToken: subscription.publicToken, subscriptionUrl });
});

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((settle) => { resolve = settle; });
  return { promise, resolve };
}

it('serializes competing unlink and rotate starts on PostgreSQL in both orders', async () => {
  for (const [owner, firstRotates] of [[62, false], [63, true]] as const) {
    const subscription = await issueAccess(owner);
    devicesPanel.devices.mockResolvedValue([fixtureDevice]);
    const { devices } = await (await accessRequest(owner, '/devices')).json();
    const service = operations();
    const firstId = randomUUID();
    const secondId = randomUUID();
    const firstDevice = firstRotates ? null : devices[0].id;
    const secondDevice = firstRotates ? devices[0].id : null;

    // Hold the user lock until PostgreSQL has queued both contenders in the intended order.
    const queued = async (count: number) => {
      await vi.waitFor(async () => {
        const [row] = await database.client.$queryRaw<{ count: bigint }[]>`
          SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
          AND objid::bigint = (hashtextextended(${subscription.userId}::text, 0) & 4294967295)`;
        expect(row.count).toBe(BigInt(count));
      });
    };
    const first = deferred<ReturnType<typeof service.start>>();
    const second = deferred<ReturnType<typeof service.start>>();
    const outcomes = Promise.allSettled([first.promise, second.promise]);
    await database.client.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${subscription.userId}::text, 0))`;
      first.resolve(service.start(subscription.userId, firstId, firstDevice));
      await queued(1);
      second.resolve(service.start(subscription.userId, secondId, secondDevice));
      await queued(2);
    });
    const [winner, loser] = await outcomes;
    expect(winner).toMatchObject({ status: 'fulfilled', value: { id: firstId, kind: firstRotates ? 'rotate' : 'detach' } });
    expect(loser).toMatchObject({ status: 'rejected', reason: { status: 409 } });
    expect(await database.client.subscription.findUnique({ where: { id: subscription.id } }))
      .toMatchObject({ publicToken: firstRotates ? null : subscription.publicToken });
    await database.client.accessOperation.update({ where: { id: firstId }, data: { completedAt: new Date() } });
  }
});

it('revokes an in-flight download, resumes a partial rotation and preserves access and white terms', async () => {
  const owner = 64;
  const subscription = await issueAccess(owner);
  const whiteUrl = 'https://vpn.example.test/sub/white';
  const whiteId = 164n;
  const bytes = 1_073_741_824n;
  await database.client.whiteAccess.create({ data: {
    subscriptionId: subscription.id, telegramId: BigInt(owner), targetBytes: bytes,
    panelUserId: whiteId, issuedAt: new Date(), expiresAt: subscription.expiresAt, subscriptionUrl: whiteUrl,
  } });
  const began = deferred<void>();
  const fetchPanel = deferred<Awaited<ReturnType<typeof publicPanel.fetchProfile>>>();
  publicPanel.fetchProfile.mockImplementationOnce(() => {
    began.resolve();
    return fetchPanel.promise;
  });
  const download = publicStatus(subscription.publicToken);
  await began.promise;
  const id = randomUUID();
  const path = `/subscription/rotate/${id}`;
  expect((await accessRequest(owner, path, 'POST', { confirmed: true })).status).toBe(202);
  fetchPanel.resolve({ kind: 'profiles', format: 'xray-json', profiles: [{ remarks: 'Main', outbounds: [] }], headers: new Headers() });
  expect(await download).toBe(404);
  expect(await publicStatus(subscription.publicToken)).toBe(404);
  expect(await (await request(initData(owner))).json()).toEqual({ status: 'rotating' });
  expect(await (await accessRequest(owner, '/access-operations')).json()).toMatchObject({ id, status: 'pending' });

  devicesPanel.connectionAccount.mockResolvedValue({ id: Number(whiteId), subscriptionUrl: whiteUrl });
  devicesPanel.rotateConnection
    .mockResolvedValueOnce({ id: owner, subscriptionUrl: subscriptionUrl + '-new' })
    .mockRejectedValueOnce(new Error('Lost white revoke response'))
    .mockResolvedValueOnce({ id: Number(whiteId), subscriptionUrl: whiteUrl + '-new' });
  devicesPanel.resetDevices.mockResolvedValue(undefined);
  for (let step = 0; step < 4; step++) expect(await operations().processNext()).toBe(true);
  expect(await (await accessRequest(owner, `/access-operations/${id}`)).json()).toMatchObject({ status: 'pending' });
  for (let step = 0; step < 2; step++) expect(await operations().processNext(new Date(Date.now() + 10_000))).toBe(true);
  expect(await (await accessRequest(owner, path, 'POST', { confirmed: true })).json()).toMatchObject({ id, status: 'completed' });
  expect(devicesPanel.resetDevices.mock.calls).toEqual([[owner], [Number(whiteId)]]);
  const rotated = await database.client.subscription.findUniqueOrThrow({ where: { id: subscription.id } });
  expect(rotated).toMatchObject({ expiresAt: subscription.expiresAt, confirmedDeviceLimit: 1 });
  expect(rotated.publicToken).not.toBe(subscription.publicToken);
  expect(await (await request(initData(owner))).json()).toMatchObject({
    status: 'issued', subscriptionUrl: `${subscriptionOrigin}/api/vpn/sub/${rotated.publicToken}`,
  });
  expect(await database.client.whiteAccess.findUnique({ where: { subscriptionId: subscription.id } }))
    .toMatchObject({ expiresAt: subscription.expiresAt, targetBytes: bytes, subscriptionUrl: whiteUrl + '-new' });
});

it('blocks operations on expired access and completes an accepted rotation without a white account', async () => {
  const owner = 65;
  const subscription = await issueAccess(owner);
  const expire = () => database.client.subscription.update({ where: { id: subscription.id }, data: { expiresAt: new Date(0) } });
  const begin = (id: string) => accessRequest(owner, `/subscription/rotate/${id}`, 'POST', { confirmed: true });
  const id = randomUUID();
  expect((await begin(id)).status).toBe(202);
  await expire();
  devicesPanel.rotateConnection.mockResolvedValueOnce({ id: owner, subscriptionUrl: subscriptionUrl + '-new' });
  devicesPanel.resetDevices.mockResolvedValue(undefined);
  for (let step = 0; step < 3; step++) expect(await operations().processNext()).toBe(true);
  expect(await (await request(initData(owner))).json()).toMatchObject({ status: 'expired' });
  expect(await (await begin(id)).json()).toMatchObject({ id, status: 'completed' });
  expect((await begin(randomUUID())).status).toBe(409);
  expect((await accessRequest(owner, `/devices/${'x'.repeat(43)}/detach/${randomUUID()}`, 'POST')).status).toBe(409);
});

it('waits for rotation before provisioning a queued renewal and first white quota', async () => {
  const owner = 66;
  const subscription = await issueAccess(owner);
  const tasks = new PanelTasks(database);
  const trials = new TrialsService(database, tasks);
  const whitePanel = {
    provisionWhite: vi.fn().mockResolvedValue({ id: 166, subscriptionUrl: 'https://vpn.example.test/sub/white' }),
    whiteTraffic: vi.fn(),
  };
  const white = new WhiteAccess(database, whitePanel, mainSquadUuid);
  const mainPanel = {
    findTrial: vi.fn(), createTrial: vi.fn(),
    provisionPaid: vi.fn().mockResolvedValue({ id: owner, subscriptionUrl: subscriptionUrl + '-new' }),
  };
  const mainWorker = new TrialWorker(database, tasks, trials, mainPanel);
  const access = operations();
  const id = randomUUID();
  await access.start(subscription.userId, id, null);

  const now = new Date();
  const bytes = 10_737_418_240n;
  const terms = await database.client.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${subscription.userId}::text, 0))`;
    const expiresAt = await trials.applyPayment(tx, subscription.userId, owner, mainSquadUuid, now, 30);
    expect(await white.addPackage(tx, subscription.id, BigInt(owner), bytes, now)).toBe(true);
    return expiresAt;
  });
  const queued = await database.client.subscription.findUniqueOrThrow({ where: { id: subscription.id } });
  expect(queued).toMatchObject({ publicToken: null, expiresAt: subscription.expiresAt, paidUntil: terms });
  expect(await mainWorker.processNext()).toBe(false);
  expect(await white.processNext(trials)).toBe(false);
  expect(mainPanel.provisionPaid).not.toHaveBeenCalled();
  expect(whitePanel.provisionWhite).not.toHaveBeenCalled();

  devicesPanel.connectionAccount.mockResolvedValueOnce(null);
  devicesPanel.rotateConnection.mockResolvedValueOnce({ id: owner, subscriptionUrl: subscriptionUrl + '-new' });
  for (let step = 0; step < 3; step++) expect(await access.processNext()).toBe(true);
  const rotated = await database.client.subscription.findUniqueOrThrow({ where: { id: subscription.id } });
  expect(rotated).toMatchObject({ expiresAt: subscription.expiresAt, confirmedDeviceLimit: 1 });
  expect(rotated.publicToken).not.toBe(subscription.publicToken);
  expect(await mainWorker.processNext()).toBe(true);
  expect(await white.processNext(trials)).toBe(true);
  expect(await database.client.subscription.findUnique({ where: { id: subscription.id } }))
    .toMatchObject({ publicToken: rotated.publicToken, expiresAt: terms, confirmedDeviceLimit: 3 });
  expect(await database.client.whiteAccess.findUnique({ where: { subscriptionId: subscription.id } }))
    .toMatchObject({ expiresAt: terms, targetBytes: bytes, deviceLimit: 0 });
});
