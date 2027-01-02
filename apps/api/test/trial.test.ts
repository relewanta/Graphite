import { createHmac, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { readDatabaseUrl } from '../src/env.js';
import type { TrialStatus } from '@graphite/shared';
import type { PanelAccount } from '../src/panel/remnawave.js';

const dist = '../dist/';
const { createApp }: typeof import('../src/app.module.js') = await import(dist + 'app.module.js');
const { DatabaseService }: typeof import('../src/database.service.js') = await import(dist + 'database.service.js');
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
  app = await createApp(url.toString(), { botToken, mainSquadUuid, subscriptionOrigin });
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
  expect(await (await request(owner)).json()).toEqual({ status: 'available' });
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
  expect(await (await request(initData(43))).json()).toEqual({ status: 'available' });

  await database.client.subscription.updateMany({ data: { expiresAt: new Date(0) } });
  const repeat = await request(owner, 'POST');
  expect(repeat.status).toBe(200);
  expect(await repeat.json()).toEqual({ status: 'expired', expiresAt: new Date(0).toISOString() });
  expect(await database.client.panelTask.count()).toBe(1);
});
