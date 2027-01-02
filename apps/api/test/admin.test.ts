import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { GrammyError, InputFile } from 'grammy';
import type { Api } from 'grammy';
import { generate, generateSecret } from 'otplib';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { readDatabaseUrl } from '../src/env.js';

const dist = '../dist/';
const { createApp }: typeof import('../src/app.module.js') = await import(dist + 'app.module.js');
const { DatabaseService }: typeof import('../src/database.service.js') = await import(dist + 'database.service.js');
const { passwordHash, sealSecret }: typeof import('../src/admin/auth.js') = await import(dist + 'admin/auth.js');
const { AdminTelegramWorker }: typeof import('../src/admin/telegram-worker.js') = await import(dist + 'admin/telegram-worker.js');
const { UsersService }: typeof import('../src/users/users.service.js') = await import(dist + 'users/users.service.js');
const { messageContent, uploadType }: typeof import('../src/admin/broadcast-content.js') = await import(dist + 'admin/broadcast-content.js');

const schema = `graphite_admin_${randomUUID().replaceAll('-', '')}`;
const workspace = fileURLToPath(new URL('../../../', import.meta.url));
const config = {
  key: Buffer.alloc(32, 9), origin: 'https://admin.example.test', host: 'admin.example.test',
  miniappUrl: 'https://miniapp.example.test', operatorId: 99, squad: '56e53ade-2182-46cf-a3af-5b1887d7e276',
};
const password = 'a fixture-only password';
let database: InstanceType<typeof DatabaseService>;
let app: Awaited<ReturnType<typeof createApp>>;

beforeAll(async () => {
  const url = new URL(readDatabaseUrl(process.env));
  url.searchParams.set('schema', schema);
  execFileSync('pnpm', ['--filter', '@graphite/api', 'db:migrate:deploy'], {
    cwd: workspace, env: { ...process.env, DATABASE_URL: url.toString() }, stdio: 'pipe',
  });
  database = new DatabaseService(url.toString());
  app = await createApp(url.toString(), { botToken: 'test', mainSquadUuid: config.squad, whiteEnabled: true,
    subscriptionOrigin: 'https://subs.example.test' },
    null, undefined, undefined, config);
  await app.listen(0, '127.0.0.1');
  config.host = new URL(await app.getUrl()).host;
}, 30_000);

afterAll(async () => {
  await app?.close();
  if (database) {
    await database.client.$executeRawUnsafe(`DROP SCHEMA "${schema}" CASCADE`);
    await database.onApplicationShutdown();
  }
});

async function request(path: string, body?: object, session?: { cookie: string; csrf: string }, origin = config.origin) {
  const media = body instanceof FormData;
  return fetch(`${await app.getUrl()}/api/admin/${path}`, {
    method: body ? 'POST' : 'GET',
    headers: {
      Host: config.host, Origin: origin,
      ...(media ? {} : { 'Content-Type': 'application/json' }),
      ...(session ? { Cookie: session.cookie, 'X-CSRF-Token': session.csrf } : {}),
    },
    body: body ? media ? body : JSON.stringify(body) : undefined,
  });
}

async function account(login: string) {
  const secret = generateSecret();
  await database.client.adminAccount.create({
    data: { login, passwordHash: await passwordHash(password), totpSecret: sealSecret(secret, config.key), lastStep: 0 },
  });
  return { login, password, code: await generate({ secret }) };
}

async function signIn(login: string) {
  const response = await request('login', await account(login));
  expect(response.status).toBe(200);
  const cookie = response.headers.get('set-cookie')!;
  expect(cookie).toContain('Secure; HttpOnly; SameSite=Strict; Max-Age=28800');
  return { cookie: cookie.split(';')[0], csrf: (await response.json()).csrf as string };
}

it('consumes TOTP once and enforces origin, CSRF, expiration and logout everywhere', async () => {
  const credentials = await account('session-test');
  const login = await request('login', credentials);
  expect(login.status).toBe(200);
  const session = { cookie: login.headers.get('set-cookie')!.split(';')[0], csrf: (await login.json()).csrf as string };
  expect((await request('login', credentials)).status).toBe(401);
  expect((await request('session', undefined, session)).status).toBe(200);
  expect((await request('logout', { all: true }, { ...session, csrf: 'wrong' })).status).toBe(403);
  expect((await request('logout', { all: true }, session, 'https://miniapp.example.test')).status).toBe(403);
  await database.client.adminSession.updateMany({ where: { login: credentials.login }, data: { expiresAt: new Date(0) } });
  expect((await request('session', undefined, session)).status).toBe(401);

  const active = await signIn('revoke-test');
  expect((await request('logout', { all: true }, active)).status).toBe(200);
  expect((await request('session', undefined, active)).status).toBe(401);
  expect(await database.client.adminNotification.count()).toBe(2);

  const wrong = { ...credentials, login: 'throttle-test' };
  for (let attempt = 0; attempt < 5; attempt++) expect((await request('login', wrong)).status).toBe(401);
  expect((await request('login', wrong)).status).toBe(429);
});

it('adds days once to an issued trial and keeps unspent traffic past expiration', async () => {
  const session = await signIn('grant-test');
  const users = new UsersService(database);
  const userId = await users.ensureTelegramUser(778);
  const expiry = new Date(Date.now() - 3_600_000);
  const trial = await database.client.subscription.create({
    data: { userId, panelUserId: 100n, state: 'ISSUED', expiresAt: expiry },
  });
  await database.client.whiteAccess.create({
    data: { subscriptionId: trial.id, targetBytes: 1_073_741_824n, trialGranted: true, telegramId: 778n },
  });
  const grant = `users/${userId}/grants/${randomUUID()}`;
  const operations = await Promise.all([
    request(grant, { kind: 'days', amount: 2 }, session),
    request(grant, { kind: 'days', amount: 2 }, session),
  ]);
  expect(operations.map((response) => response.status)).toEqual([201, 201]);
  const [first, second] = await Promise.all(operations.map((response) => response.json()));
  expect(first).toEqual(second);
  const current = await database.client.subscription.findUniqueOrThrow({ where: { id: trial.id } });
  expect(current).toMatchObject({ paidUntil: null, expiresAt: expiry, state: 'PENDING' });
  expect(current.manualUntil?.getTime()).toBeLessThan(Date.now() + 2 * 86_400_000 + 1_000);
  expect(current.manualUntil?.getTime()).toBeGreaterThan(Date.now() + 2 * 86_400_000 - 5_000);
  expect((await request(`users/${userId}/grants/${randomUUID()}`, { kind: 'gigabytes', amount: 2 }, session)).status).toBe(409);
  expect(await database.client.whiteAccess.findUnique({ where: { subscriptionId: trial.id } }))
    .toMatchObject({ targetBytes: 1_073_741_824n, trialGranted: true });
});

it('validates message size, UTF-16 ranges, button count and media signatures', () => {
  const make = (text: string, media = false) => messageContent({ text, entities: [], buttons: [] }, media, config.miniappUrl);
  expect(make('👍'.repeat(4_096)).text).toHaveLength(8_192);
  expect(() => make('a'.repeat(4_097))).toThrow();
  expect(() => make('a'.repeat(1_025), true)).toThrow();
  expect(() => messageContent({ text: '👍', entities: [{ type: 'bold', offset: 1, length: 1 }], buttons: [] },
    false, config.miniappUrl)).toThrow();
  expect(() => messageContent({ text: 'ok', entities: [], buttons: [1, 2, 3, 4] }, false, config.miniappUrl)).toThrow();
  expect(() => uploadType({ buffer: Buffer.from('fake') })).toThrow();
});

it('reuses uploaded media, respects retry_after and never replays an uncertain send after restart', async () => {
  const session = await signIn('broadcast-test');
  await database.client.adminNotification.updateMany({ data: { state: 'SENT' } });
  const users = new UsersService(database);
  for (const id of [501, 502, 503, 504]) await users.ensureTelegramUser(id);
  await users.updateTelegramBlock('504', true, new Date());
  // Keep the campaign fixture isolated from the preceding grant.
  await users.updateTelegramBlock('778', true, new Date());
  const id = randomUUID();
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR9sAAAAASUVORK5CYII=', 'base64');
  const form = new FormData();
  form.set('media', new Blob([png], { type: 'image/png' }), 'picture.png');
  form.set('details', JSON.stringify({
    text: 'Привет', entities: [{ type: 'bold', offset: 0, length: 6 }],
    buttons: [{ type: 'miniapp', label: 'Открыть' }],
  }));
  expect((await request(`broadcasts/${id}`, form, session)).status).toBe(201);
  expect((await request(`broadcasts/${id}/test`, {}, session)).status).toBe(201);

  const rateLimit = new GrammyError('rate', { ok: false, error_code: 429, description: 'Too many requests',
    parameters: { retry_after: 2 } }, 'sendPhoto', {});
  const success: Awaited<ReturnType<Api['sendPhoto']>> = {
    message_id: 1, date: 1, chat: { id: 99, type: 'private', first_name: 'fixture' },
    photo: [{ file_id: 'photo-fixture', file_unique_id: 'fixture', width: 1, height: 1 }],
  };
  const sendPhoto = vi.fn<Api['sendPhoto']>()
    .mockResolvedValueOnce(success).mockRejectedValueOnce(rateLimit)
    .mockRejectedValueOnce(new Error('connection lost')).mockResolvedValue(success);
  const telegram = { sendPhoto, sendMessage: vi.fn<Api['sendMessage']>(), sendVideo: vi.fn<Api['sendVideo']>() };
  const worker = new AdminTelegramWorker(database, users, telegram, '99');
  expect(await worker.processNext()).toBe(true);
  expect(sendPhoto.mock.calls[0][1]).toBeInstanceOf(InputFile);
  for (let index = 0; index < 2; index++) {
    const launch = await request(`broadcasts/${id}/launch`, { audience: 'all', confirmed: true }, session);
    expect(await launch.json()).toMatchObject({ pending: 3 });
  }
  expect(await worker.processNext(new Date(Date.now() + 100))).toBe(true);
  expect(await worker.processNext(new Date(Date.now() + 150))).toBe(false);
  const resumed = new AdminTelegramWorker(database, users, telegram, '99');
  for (let index = 0; index < 3; index++) {
    expect(await resumed.processNext(new Date(Date.now() + 3_000 + index * 1_000))).toBe(true);
  }
  expect(await resumed.processNext(new Date(Date.now() + 8_000))).toBe(false);
  expect(sendPhoto.mock.calls.slice(1).every((call) => call[1] === 'photo-fixture')).toBe(true);
  expect(sendPhoto.mock.calls.every((call) => call[2]?.caption === 'Привет' && !!call[2]?.reply_markup)).toBe(true);
  expect(await (await request(`broadcasts/${id}`, undefined, session)).json())
    .toMatchObject({ sent: 2, unknown: 1, pending: 0, failed: 0 });
});


it('queues the first white grant once for an active paid subscription', async () => {
  const session = await signIn('first-white-grant');
  const users = new UsersService(database);
  const paidUserId = await users.ensureTelegramUser(779);
  const paidUntil = new Date(Date.now() + 2 * 86_400_000);
  const paid = await database.client.subscription.create({
    data: { userId: paidUserId, panelUserId: 101n, state: 'ISSUED', expiresAt: paidUntil, paidUntil },
  });
  const path = `users/${paidUserId}/grants/${randomUUID()}`;
  for (let count = 0; count < 2; count++) {
    expect((await request(path, { kind: 'gigabytes', amount: 2 }, session)).status).toBe(201);
  }
  expect(await database.client.whiteAccess.findUnique({ where: { subscriptionId: paid.id } }))
    .toMatchObject({ targetBytes: 2_147_483_648n, trialGranted: false, nextAttemptAt: expect.any(Date) });
});
