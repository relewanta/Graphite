import type { QueryClient } from '@tanstack/react-query';
import type { MiniappStatus } from '@graphite/shared';

export type RefreshScope = 'all' | 'core' | 'details';
export type RefreshMiniapp = (scope?: RefreshScope, replaceInFlight?: boolean) => Promise<void>;

export function miniappKeys(initData: string) {
  const all = ['miniapp', initData] as const;
  const core = [...all, 'core'] as const;
  const details = [...all, 'details'] as const;
  return {
    all, core, details,
    status: [...core, 'status'] as const,
    operation: [...core, 'operation'] as const,
    quota: [...details, 'quota'] as const,
    devices: [...details, 'devices'] as const,
  };
}

export function refetchMiniapp(client: QueryClient, initData: string, scope: RefreshScope, replaceInFlight = false) {
  return client.refetchQueries({ queryKey: miniappKeys(initData)[scope], type: 'active' }, { cancelRefetch: replaceInFlight });
}

export function relatedState(status: MiniappStatus | undefined, operation: { id: string; status: string } | null | undefined) {
  const { access, billing, white } = status ?? {};
  const devices = billing?.devices;
  return JSON.stringify([
    access, white?.revision,
    devices?.limit, devices?.updating, devices?.requestedLimit, devices?.scheduled,
    billing?.result?.id, billing?.result?.fulfillment,
    operation?.id, operation?.status,
  ]);
}

const progressInterval = 2_000;
const coreInterval = 10_000;
const fullInterval = 60_000;

export function watchMiniapp({ canRefresh, pending, refresh }: {
  canRefresh: () => boolean;
  pending: () => boolean;
  refresh: RefreshMiniapp;
}) {
  let lastFull = Date.now();
  let lastCore = lastFull;
  let lastResume = -Infinity;

  function run(scope: 'all' | 'core', now: number) {
    lastCore = now;
    if (scope === 'all') lastFull = now;
    void refresh(scope);
  }

  const timer = setInterval(() => {
    if (!canRefresh()) return;
    const now = Date.now();
    if (now - lastFull >= fullInterval) run('all', now);
    else if (now - lastCore >= (pending() ? progressInterval : coreInterval)) run('core', now);
  }, progressInterval);

  return {
    resume() {
      const now = Date.now();
      if (!canRefresh() || now - lastResume < 250) return;
      lastResume = now;
      run('all', now);
    },
    stop: () => clearInterval(timer),
  };
}
