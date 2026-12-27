import { expect, it, vi } from 'vitest';
import type { ClaimedTrial } from '../src/panel/panel-tasks.js';

const clientPath = '../dist/panel/remnawave.js';
const { RemnawaveClient }: typeof import('../src/panel/remnawave.js') = await import(clientPath);

const uuid = '56e53ade-2182-46cf-a3af-5b1887d7e276';
const now = new Date('2026-12-27T09:00:00.000Z');
const expiresAt = new Date('2026-12-30T09:00:00.000Z');
const trial: ClaimedTrial = {
  id: uuid,
  subscriptionId: uuid,
  username: 'gt_56e53ade218246cfa3af5b1887d7e276',
  telegramId: 123n,
  mainSquadUuid: uuid,
  state: 'PENDING',
  attempts: 1,
  nextAttemptAt: now,
  expiresAt,
};

const subscriptionUrl = 'https://vpn.example.test/sub/test';
const account = {
  id: 42, shortUuid: 'test', username: trial.username, status: 'ACTIVE',
  expireAt: expiresAt.toISOString(), telegramId: 123,
  trafficLimitBytes: 0, trafficLimitStrategy: 'NO_RESET', hwidDeviceLimit: 3,
  activeInternalSquads: [{ uuid, name: 'Main' }], subscriptionUrl,
  email: null, description: null, tag: null, externalSquadUuid: null,
  trojanPassword: 'fixture-only', vlessUuid: uuid, ssPassword: 'fixture-only',
  lastTriggeredThreshold: 0, subRevokedAt: null, lastTrafficResetAt: null,
  createdAt: now.toISOString(), updatedAt: now.toISOString(),
  userTraffic: {
    usedTrafficBytes: 0, lifetimeUsedTrafficBytes: 0, onlineAt: null,
    firstConnectedAt: null, lastConnectedNodeUuid: null,
  },
};

it('sends a 3-device, unlimited trial for the main squad only to Remnawave 3.4.11', async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ response: account }, { status: 201 }));
  const client = new RemnawaveClient('https://panel.example.test', 'fixture-token', fetcher);

  expect(await client.createTrial(trial)).toEqual({ id: 42, subscriptionUrl });
  const [url, options] = fetcher.mock.calls[0];
  expect(String(url)).toBe('https://panel.example.test/api/users');
  expect(options?.method).toBe('POST');
  expect(new Headers(options?.headers).get('authorization')).toBe('Bearer fixture-token');
  expect(JSON.parse(String(options?.body))).toEqual({
    username: trial.username,
    status: 'ACTIVE',
    expireAt: '2026-12-30T09:00:00.000Z',
    telegramId: 123,
    trafficLimitBytes: 0,
    trafficLimitStrategy: 'NO_RESET',
    hwidDeviceLimit: 3,
    activeInternalSquads: [uuid],
  });
});

it('distinguishes official absence and duplicate errors and refuses a mismatched account', async () => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ errorCode: 'A025' }, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ errorCode: 'A019' }, { status: 400 }))
    .mockResolvedValueOnce(Response.json({ response: { ...account, telegramId: 999 } }));
  const client = new RemnawaveClient('https://panel.example.test', 'fixture-token', fetcher);

  expect(await client.findTrial(trial)).toBeNull();
  expect(String(fetcher.mock.calls[0][0])).toBe(
    `https://panel.example.test/api/users/by-username/${trial.username}`,
  );
  await expect(client.createTrial(trial)).rejects.toMatchObject({ retryable: true });
  await expect(client.findTrial(trial)).rejects.toMatchObject({ retryable: false });
});

it('treats the username lookup A063 as absence so the trial can be created', async () => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ errorCode: 'A063' }, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ response: account }, { status: 201 }));
  const client = new RemnawaveClient('https://panel.example.test', 'fixture-token', fetcher);

  const issued = await client.findTrial(trial) ?? await client.createTrial(trial);
  expect(issued).toEqual({ id: 42, subscriptionUrl });
  expect(fetcher.mock.calls.map(([, options]) => options?.method)).toEqual(['GET', 'POST']);
});

it('logs method and path for an unrelated 404 without copying secrets from the response', async () => {
  const fetcher = vi.fn<typeof fetch>()
    .mockImplementation(async () => Response.json({ message: 'fixture-secret' }, { status: 404 }));
  const client = new RemnawaveClient('https://panel.example.test', 'fixture-token', fetcher);

  await expect(client.findTrial(trial)).rejects.toMatchObject({
    message: `GET /api/users/by-username/${trial.username}: Remnawave returned HTTP 404.`,
    retryable: false,
  });
  await expect(client.createTrial(trial)).rejects.toMatchObject({
    message: 'POST /api/users: Remnawave returned HTTP 404.',
    retryable: false,
  });
});

it('renews an expired account by its original numeric ID and restores ACTIVE with the main squad', async () => {
  const renewal = { ...trial, expiresAt: new Date('2027-01-26T09:00:00Z') };
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
    response: { ...account, expireAt: renewal.expiresAt.toISOString() },
  }));
  const client = new RemnawaveClient('https://panel.example.test', 'fixture-token', fetcher);

  expect(await client.provisionPaid(renewal, 42n)).toEqual({ id: 42, subscriptionUrl });
  expect(fetcher).toHaveBeenCalledTimes(1);
  const [url, options] = fetcher.mock.calls[0];
  expect(String(url)).toBe('https://panel.example.test/api/users');
  expect(options?.method).toBe('PATCH');
  expect(JSON.parse(String(options?.body))).toEqual({
    id: 42, status: 'ACTIVE', expireAt: renewal.expiresAt.toISOString(),
    trafficLimitBytes: 0, trafficLimitStrategy: 'NO_RESET', hwidDeviceLimit: 3,
    activeInternalSquads: [uuid],
  });
});

it('recovers paid access by finding and updating an account with an old expiry', async () => {
  const renewal = { ...trial, expiresAt: new Date('2027-01-26T09:00:00Z') };
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ response: { ...account, status: 'EXPIRED' } }))
    .mockResolvedValueOnce(Response.json({ response: { ...account, expireAt: renewal.expiresAt.toISOString() } }));
  const client = new RemnawaveClient('https://panel.example.test', 'fixture-token', fetcher);

  expect(await client.provisionPaid(renewal, null)).toEqual({ id: 42, subscriptionUrl });
  expect(fetcher.mock.calls.map(([, options]) => options?.method)).toEqual(['GET', 'PATCH']);
  expect(JSON.parse(String(fetcher.mock.calls[1][1]?.body)).id).toBe(42);
});
