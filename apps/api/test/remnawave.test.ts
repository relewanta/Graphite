import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ClaimedTrial } from '../src/panel/panel-tasks.js';

const clientPath = '../dist/panel/remnawave.js';
const { RemnawaveClient }: typeof import('../src/panel/remnawave.js') = await import(clientPath);

const uuid = '56e53ade-2182-46cf-a3af-5b1887d7e276';
const now = new Date('2026-12-27T09:00:00.000Z');
const expiresAt = new Date('2026-12-30T09:00:00.000Z');
beforeEach(() => vi.setSystemTime(now));
afterEach(() => vi.useRealTimers());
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

it('sends a one-device, unlimited trial for the main squad only to Remnawave 3.4.11', async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ response: { ...account, hwidDeviceLimit: 1 } }, { status: 201 }));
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
    hwidDeviceLimit: 1,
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
    .mockResolvedValueOnce(Response.json({ response: { ...account, hwidDeviceLimit: 1 } }, { status: 201 }));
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

const whiteSquad = 'c8c4095e-c53a-4b88-afcc-43a8cc37543b';
const white = {
  username: 'gw_56e53ade218246cfa3af5b1887d7e276', telegramId: 123n,
  squadUuid: whiteSquad, expiresAt, limitBytes: 1_073_741_824n, panelUserId: null,
};
const whiteAccount = {
  ...account, username: white.username, trafficLimitBytes: Number(white.limitBytes), hwidDeviceLimit: 0,
  activeInternalSquads: [{ uuid: whiteSquad, name: 'White' }],
};

it('creates the white user with the HWID limit disabled, a positive no-reset limit and only the white squad', async () => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ errorCode: 'A063' }, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ response: whiteAccount }, { status: 201 }));
  const client = new RemnawaveClient('https://panel.example.test', 'fixture-token', fetcher);
  expect(await client.provisionWhite(white)).toEqual({ id: 42, subscriptionUrl });
  expect(JSON.parse(String(fetcher.mock.calls[1][1]?.body))).toMatchObject({
    hwidDeviceLimit: 0, trafficLimitBytes: 1_073_741_824, trafficLimitStrategy: 'NO_RESET',
    activeInternalSquads: [whiteSquad],
  });
});

it('keeps the HWID limit disabled on purchase and applies the same absolute target after a lost response', async () => {
  const limitBytes = white.limitBytes + 10_737_418_240n;
  const target = { ...white, limitBytes, panelUserId: 42n };
  const applied = { ...whiteAccount, trafficLimitBytes: Number(limitBytes) };
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ response: whiteAccount }))
    .mockRejectedValueOnce(new Error('connection lost'))
    .mockResolvedValueOnce(Response.json({ response: applied }));
  const client = new RemnawaveClient('https://panel.example.test', 'fixture-token', fetcher);
  await expect(client.provisionWhite(target)).rejects.toMatchObject({ retryable: true });
  await expect(client.provisionWhite(target)).resolves.toEqual({ id: 42, subscriptionUrl });
  expect(fetcher.mock.calls.map(([, options]) => options?.method)).toEqual(['GET', 'PATCH', 'GET']);
  expect(JSON.parse(String(fetcher.mock.calls[1][1]?.body))).toMatchObject({
    hwidDeviceLimit: 0, trafficLimitBytes: Number(limitBytes),
  });
});

it('extends an exhausted white account while suppressing automatic reactivation', async () => {
  const expiry = new Date('2027-01-26T09:00:00Z');
  const exhausted = {
    ...whiteAccount, status: 'EXPIRED',
    userTraffic: { ...whiteAccount.userTraffic, usedTrafficBytes: Number(white.limitBytes) },
  };
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ response: exhausted }))
    .mockResolvedValueOnce(Response.json({ response: { ...exhausted, expireAt: expiry.toISOString() } }));
  const client = new RemnawaveClient('https://panel.example.test', 'fixture-token', fetcher);
  await client.provisionWhite({ ...white, expiresAt: expiry, panelUserId: 42n });
  const patch = JSON.parse(String(fetcher.mock.calls[1][1]?.body));
  expect(patch).toMatchObject({ status: 'DISABLED', expireAt: expiry.toISOString(), hwidDeviceLimit: 0 });
  expect(patch).not.toHaveProperty('trafficLimitBytes');
});

it('keeps white access disabled when a top-up still falls below the observed usage', async () => {
  const limitBytes = white.limitBytes + 10_737_418_240n;
  const exhausted = {
    ...whiteAccount, status: 'LIMITED',
    userTraffic: { ...whiteAccount.userTraffic, usedTrafficBytes: Number(limitBytes) },
  };
  const disabled = { ...exhausted, status: 'DISABLED' };
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ response: exhausted }))
    .mockResolvedValueOnce(Response.json({ response: disabled }))
    .mockResolvedValueOnce(Response.json({ response: { ...disabled, trafficLimitBytes: Number(limitBytes) } }));
  const client = new RemnawaveClient('https://panel.example.test', 'fixture-token', fetcher);
  await client.provisionWhite({ ...white, limitBytes, panelUserId: 42n });
  expect(fetcher.mock.calls.map(([, options]) => options?.method)).toEqual(['GET', 'POST', 'PATCH']);
  expect(String(fetcher.mock.calls[1][0])).toBe('https://panel.example.test/api/users/42/actions/disable');
  expect(JSON.parse(String(fetcher.mock.calls[2][1]?.body))).toMatchObject({
    status: 'DISABLED', trafficLimitBytes: Number(limitBytes), hwidDeviceLimit: 0,
  });
});

it('sets purchased HWID limits and resets bindings by numeric account ID', async () => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ response: { ...account, hwidDeviceLimit: 5 } }))

    .mockResolvedValueOnce(Response.json({ response: { total: 0, devices: [] } }));
  const client = new RemnawaveClient('https://panel.example.test', 'fixture-token', fetcher);

  await expect(client.provisionPaid(trial, 42n, 5)).resolves.toEqual({ id: 42, subscriptionUrl });
  expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toMatchObject({ hwidDeviceLimit: 5 });
  await client.resetDevices(42);
  const [url, options] = fetcher.mock.calls[1];
  expect(String(url)).toBe('https://panel.example.test/api/hwid/devices/delete-all');
  expect(options?.method).toBe('POST');
  expect(JSON.parse(String(options?.body))).toEqual({ userId: 42 });
});


it('disables the limit on an existing white account without changing its other terms', async () => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ response: { ...whiteAccount, hwidDeviceLimit: 3 } }))
    .mockResolvedValueOnce(Response.json({ response: whiteAccount }));
  const client = new RemnawaveClient('https://panel.example.test', 'fixture-token', fetcher);
  await client.disableWhiteDeviceLimit(white, 42n);
  expect(JSON.parse(String(fetcher.mock.calls[1][1]?.body))).toEqual({ id: 42, hwidDeviceLimit: 0 });
});

it('reconciles an accepted revoke after the response was lost', async () => {
  const rotatedUrl = 'https://vpn.example.test/sub/reissued';
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ response: account }))
    .mockRejectedValueOnce(new Error('connection lost'))
    .mockResolvedValueOnce(Response.json({ response: { ...account, subscriptionUrl: rotatedUrl } }));
  const client = new RemnawaveClient('https://panel.example.test', 'fixture-token', fetcher);
  await expect(client.rotateConnection(trial, 42n, subscriptionUrl)).rejects.toMatchObject({ retryable: true });
  await expect(client.rotateConnection(trial, 42n, subscriptionUrl)).resolves.toEqual({ id: 42, subscriptionUrl: rotatedUrl });
  expect(fetcher.mock.calls.map(([, options]) => options?.method)).toEqual(['GET', 'POST', 'GET']);
  expect(String(fetcher.mock.calls[1][0])).toBe('https://panel.example.test/api/users/42/actions/revoke');
});
