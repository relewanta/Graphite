import { QueryClient, QueryObserver } from '@tanstack/react-query';
import type { MiniappStatus } from '@graphite/shared';
import { afterEach, expect, it, vi } from 'vitest';
import { miniappKeys, refetchMiniapp, relatedState, watchMiniapp } from '../src/miniapp-refresh';

const initData = 'test-session';
const expiresAt = '2030-01-01T00:00:00Z';
const access = { status: 'issued', expiresAt, subscriptionUrl: 'https://vpn.example.test/original' } as const;
const initial: MiniappStatus = {
  access,
  white: { status: 'issued', revision: 1, packages: [], canBuy: true },
  billing: {
    priceKopecks: 100, result: null, order: null,
    devices: {
      limit: 3, renewalDevices: 3, offers: [], nextLimit: 3, canReduce: false,
      requestedLimit: null, scheduled: null, updating: false,
    },
  },
};

afterEach(() => vi.useRealTimers());

it('refreshes lightweight state sooner during work and details every sixty visible seconds', async () => {
  vi.useFakeTimers();
  const refresh = vi.fn(async () => {});
  let busy = false;
  let visible = true;
  let online = true;
  const watch = watchMiniapp({ canRefresh: () => visible && online, pending: () => busy, refresh });
  try {
    await vi.advanceTimersByTimeAsync(8_000);
    expect(refresh).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(refresh).toHaveBeenLastCalledWith('core');
    busy = true;
    refresh.mockClear();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(refresh.mock.calls).toEqual([['core'], ['core']]);
    await vi.advanceTimersByTimeAsync(44_000);
    expect(refresh.mock.calls).not.toContainEqual(['all']);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(refresh).toHaveBeenLastCalledWith('all');

    visible = false;
    refresh.mockClear();
    await vi.advanceTimersByTimeAsync(120_000);
    watch.resume();
    expect(refresh).not.toHaveBeenCalled();
    visible = true;
    online = false;
    watch.resume();
    expect(refresh).not.toHaveBeenCalled();
    online = true;
    watch.resume();
    watch.resume();
    expect(refresh.mock.calls).toEqual([['all']]);
  } finally {
    watch.stop();
  }
});

it('refreshes the entire session together and keeps cached values while requests run or fail', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  const keys = miniappKeys(initData);
  let releaseStatus!: (status: MiniappStatus) => void;
  const status = new QueryObserver(client, {
    queryKey: keys.status, initialData: initial,
    queryFn: () => new Promise<MiniappStatus>((resolve) => { releaseStatus = resolve; }),
  });
  const devices = new QueryObserver(client, {
    queryKey: keys.devices, initialData: { limit: 3, devices: ['old'] },
    queryFn: async () => ({ limit: 4, devices: ['new'] }),
  });
  const quota = new QueryObserver(client, {
    queryKey: keys.quota, initialData: 50,
    queryFn: async () => { throw new Error('Temporary outage'); },
  });
  const otherSession = vi.fn(async () => initial);
  const unrelated = new QueryObserver(client, {
    queryKey: miniappKeys('another-session').status, initialData: initial, queryFn: otherSession,
  });
  const subscriptions = [status, devices, quota, unrelated].map((query) => query.subscribe(() => {}));
  try {
    const refresh = refetchMiniapp(client, initData, 'all');
    expect(status.getCurrentResult()).toMatchObject({ isPending: false, isFetching: true, data: initial });
    expect(devices.getCurrentResult().data).toEqual({ limit: 3, devices: ['old'] });
    const updated: MiniappStatus = {
      ...initial,
      access: { ...access, expiresAt: '2030-02-01T00:00:00Z', subscriptionUrl: 'https://vpn.example.test/new' },
      billing: {
        priceKopecks: 200, order: null,
        result: {
          id: 'checked-invoice', kind: 'DEVICE_ADDON', state: 'PAID', amountKopecks: 100,
          paymentConfirmed: true, fulfillment: 'issued', expired: false,
        },
      },
    };
    releaseStatus(updated);
    await refresh;
    expect(status.getCurrentResult().data).toEqual(updated);
    expect(devices.getCurrentResult().data).toEqual({ limit: 4, devices: ['new'] });
    expect(quota.getCurrentResult()).toMatchObject({ data: 50, isPending: false, isRefetchError: true });
    expect(otherSession).not.toHaveBeenCalled();
  } finally {
    for (const unsubscribe of subscriptions) unsubscribe();
    client.clear();
  }
});

it('refreshes related data on provision, reductions and completed access operations', () => {
  const steady = relatedState(initial, null);
  const billing = initial.billing!;
  const devices = billing.devices!;
  const purchase = { ...initial, billing: { ...billing, devices: { ...devices, limit: 4, updating: true } } };
  expect(relatedState(purchase, null)).not.toBe(steady);
  expect(relatedState({ ...purchase, billing: { ...purchase.billing, devices: { ...purchase.billing.devices, updating: false } } }, null))
    .not.toBe(relatedState(purchase, null));
  expect(relatedState({ ...initial, billing: { ...billing, devices: {
    ...devices, scheduled: { limit: 3, startsAt: expiresAt },
  } } }, null)).not.toBe(steady);
  expect(relatedState({ ...initial, white: { ...initial.white!, revision: 2 } }, null)).not.toBe(steady);
  expect(relatedState({ ...initial, access: { status: 'rotating' } }, null)).not.toBe(steady);
  expect(relatedState(initial, { id: 'operation', status: 'completed' }))
    .not.toBe(relatedState(initial, { id: 'operation', status: 'pending' }));
  expect(relatedState({ ...initial, billing: { ...billing, priceKopecks: 200 } }, null)).toBe(steady);
});

it('discards a status request started before a subscription link was replaced', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  const requests: { signal: AbortSignal; resolve: (value: MiniappStatus) => void }[] = [];
  const observer = new QueryObserver(client, {
    queryKey: miniappKeys(initData).status, initialData: initial,
    queryFn: ({ signal }) => new Promise<MiniappStatus>((resolve) => requests.push({ signal, resolve })),
  });
  const unsubscribe = observer.subscribe(() => {});
  try {
    const background = refetchMiniapp(client, initData, 'core');
    const afterAction = refetchMiniapp(client, initData, 'all', true);
    expect(requests[0].signal.aborted).toBe(true);
    const updated = { ...initial, access: { ...access, subscriptionUrl: 'https://vpn.example.test/replaced' } };
    requests[1].resolve(updated);
    await afterAction;
    requests[0].resolve(initial);
    await background;
    expect(observer.getCurrentResult().data).toEqual(updated);
  } finally {
    unsubscribe();
    client.clear();
  }
});
