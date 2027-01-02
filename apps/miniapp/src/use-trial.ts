import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { MiniappStatus } from '@graphite/shared';
import { onlineManager, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { miniappKeys, refetchMiniapp, relatedState, watchMiniapp } from './miniapp-refresh';
import type { RefreshMiniapp } from './miniapp-refresh';
import { activateTrial, changeOrder, fetchAccessOperation, fetchStatus, fetchWhiteQuota, MiniappError } from './trial-api';
import type { OrderAction } from './trial-api';
import { useAccessOperations } from './use-access-operations';

function unauthorized(error: unknown) {
  return error instanceof MiniappError && error.status === 401;
}

const subscribeToNetwork = (changed: () => void) => onlineManager.subscribe(changed);
const isOnline = () => onlineManager.isOnline();
const isVisible = () => !document.hidden && window.Telegram?.WebApp?.isActive !== false;

export function useTrial(initData: string) {
  const client = useQueryClient();
  const online = useSyncExternalStore(subscribeToNetwork, isOnline);
  const [visible, setVisible] = useState(isVisible);
  const [expired, setExpired] = useState(false);
  const keys = miniappKeys(initData);
  const statusKey = keys.status;
  const enabled = !expired && visible;
  const onError = useCallback((error: unknown) => {
    if (unauthorized(error)) setExpired(true);
  }, []);
  const refresh = useCallback<RefreshMiniapp>((scope = 'all', replaceInFlight) => {
    if (expired || !isOnline() || !isVisible()) return Promise.resolve();
    return refetchMiniapp(client, initData, scope, replaceInFlight);
  }, [client, initData, expired]);

  const trial = useQuery({
    queryKey: statusKey,
    enabled,
    queryFn: ({ signal }) => fetchStatus(initData, signal).catch((error: unknown) => {
      onError(error);
      throw error;
    }),
    retry: (count, error) => !unauthorized(error) && count < 1,
  });
  const access = trial.data?.access;
  const white = trial.data?.white;
  const active = access?.status === 'issued' && Date.parse(access.expiresAt) > Date.now();
  const controls = useAccessOperations(initData, active, enabled && !!access && access.status !== 'available', refresh, onError);
  const quota = useQuery({
    queryKey: keys.quota,
    enabled: enabled && white?.revision !== undefined,
    queryFn: ({ signal }) => fetchWhiteQuota(initData, signal).catch((error: unknown) => {
      onError(error);
      throw error;
    }),
    retry: false,
  });

  useEffect(() => {
    if (expired) return;
    const keys = miniappKeys(initData);
    const watcher = watchMiniapp({
      canRefresh: () => isOnline() && isVisible(),
      pending: () => {
        const status = client.getQueryData<MiniappStatus>(keys.status);
        const operation = client.getQueryData<Awaited<ReturnType<typeof fetchAccessOperation>>>(keys.operation);
        return operation?.status === 'pending' || !!status?.billing?.order ||
          status?.billing?.result?.fulfillment === 'pending' || !!status?.billing?.devices?.updating ||
          status?.white?.status === 'updating' || status?.access.status === 'pending' ||
          status?.access.status === 'rotating' || status?.access.status === 'updating';
      },
      refresh,
    });
    const webApp = window.Telegram?.WebApp;
    function onVisibility() {
      setVisible(isVisible());
      watcher.resume();
    }
    const unsubscribe = onlineManager.subscribe((connected) => { if (connected) watcher.resume(); });
    webApp?.onEvent?.('activated', onVisibility);
    webApp?.onEvent?.('deactivated', onVisibility);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pageshow', onVisibility);
    window.addEventListener('focus', onVisibility);
    return () => {
      watcher.stop();
      unsubscribe();
      webApp?.offEvent?.('activated', onVisibility);
      webApp?.offEvent?.('deactivated', onVisibility);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pageshow', onVisibility);
      window.removeEventListener('focus', onVisibility);
    };
  }, [client, expired, initData, refresh]);

  const revision = relatedState(trial.data, controls.operation.data);
  const previousRevision = useRef(revision);
  useEffect(() => {
    if (previousRevision.current === revision) return;
    previousRevision.current = revision;
    void refresh('details', true);
  }, [revision, refresh]);

  const activation = useMutation({
    mutationFn: (action: OrderAction | { type: 'trial' }) => action.type === 'trial'
      ? activateTrial(initData)
      : changeOrder(initData, action),
    onSuccess: async (order, action) => {
      if (!order) return;
      await client.cancelQueries({ queryKey: statusKey });
      client.setQueryData<MiniappStatus>(statusKey, (data) => {
        if (!data?.billing || ((action.type === 'cancel' || action.type === 'check') && data.billing.order?.id !== order.id)) return data;
        if (order.canCancel) return { ...data, billing: { ...data.billing, order } };
        if (action.type !== 'cancel' || order.state === 'PAID') return data;
        const { id, kind, state, amountKopecks, trafficBytes } = order;
        return { ...data, billing: { ...data.billing, order: null, result: {
          id, kind, state, amountKopecks, trafficBytes, paymentConfirmed: false, fulfillment: null, expired: false,
        } } };
      });
    },
    onError,
    onSettled: async (_data, error) => {
      if (!unauthorized(error)) await refresh('all', true);
    },
  });
  const deadline = trial.data?.billing?.order?.deadline;
  const accessDeadline = access?.status === 'issued' ? access.expiresAt : undefined;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!deadline || expired) return;
    const target = Date.parse(deadline);
    const tick = () => {
      setNow(Date.now());
      if (Date.now() >= target) window.clearInterval(timer);
    };
    const timer = window.setInterval(tick, 250);
    tick();
    return () => window.clearInterval(timer);
  }, [deadline, expired]);
  useEffect(() => {
    if (!accessDeadline || expired) return;
    const target = Date.parse(accessDeadline);
    let timer: ReturnType<typeof setTimeout>;
    function schedule() {
      const remaining = target - Date.now();
      if (remaining <= 0) {
        setNow(Date.now());
        void refresh();
      } else {
        timer = setTimeout(schedule, Math.min(remaining, 2_147_483_647));
      }
    }
    schedule();
    return () => clearTimeout(timer);
  }, [accessDeadline, expired, refresh]);
  const remaining = deadline ? Math.max(0, Math.ceil((Date.parse(deadline) - Math.max(now, Date.now())) / 1_000)) : 0;
  return { trial, activation, controls, active, expired, online, remaining, refresh,
    quota: white?.revision !== undefined ? quota.data : null,
  };
}
