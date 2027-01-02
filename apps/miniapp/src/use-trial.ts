import { useEffect, useState, useSyncExternalStore } from 'react';
import type { MiniappStatus } from '@graphite/shared';
import { onlineManager, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { activateTrial, changeOrder, fetchStatus, fetchWhiteQuota, MiniappError } from './trial-api';
import type { OrderAction } from './trial-api';

function unauthorized(error: unknown) {
  return error instanceof MiniappError && error.status === 401;
}

const subscribeToNetwork = (changed: () => void) => onlineManager.subscribe(changed);
const isOnline = () => onlineManager.isOnline();

export function useTrial(initData: string) {
  const client = useQueryClient();
  const online = useSyncExternalStore(subscribeToNetwork, isOnline);
  const [expired, setExpired] = useState(false);
  const queryKey = ['subscription', initData] as const;
  const trial = useQuery({
    queryKey,
    enabled: !expired,
    queryFn: async () => {
      try {
        return await fetchStatus(initData);
      } catch (error) {
        if (unauthorized(error)) setExpired(true);
        throw error;
      }
    },
    retry: (count, error) => !unauthorized(error) && count < 1,
    refetchInterval: ({ state }) => {
      const access = state.data?.access;
      if (expired || unauthorized(state.error)) return false;
      if (state.data?.billing?.order || state.data?.billing?.result?.fulfillment === 'pending' ||
          state.data?.billing?.devices?.updating || state.data?.white?.status === 'updating' ||
          access?.status === 'pending' || access?.status === 'updating' || access?.status === 'rotating') return 2_000;
      if (state.data?.billing) return 10_000;
      if (access?.status === 'issued' && Date.parse(access.expiresAt) > Date.now()) {
        return Math.max(1_000, Math.min(60_000, Date.parse(access.expiresAt) - Date.now()));
      }
      return false;
    },
  });
  const white = trial.data?.white;
  const quota = useQuery({
    queryKey: ['white-traffic', initData, white?.revision],
    enabled: !expired && white?.revision !== undefined,
    queryFn: () => fetchWhiteQuota(initData),
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: 'always',
  });
  const activation = useMutation({
    mutationFn: (action: OrderAction | { type: 'trial' }) => action.type === 'trial'
      ? activateTrial(initData)
      : changeOrder(initData, action),
    onSuccess: async (order, action) => {
      await client.cancelQueries({ queryKey });
      if (order) {
        client.setQueryData<MiniappStatus>(queryKey, (data) => {
          if (!data?.billing || ((action.type === 'cancel' || action.type === 'check') && data.billing.order?.id !== order.id)) return data;
          return { ...data, billing: { ...data.billing, order: order.canCancel ? order : null } };
        });
      }
      await client.invalidateQueries({ queryKey });
    },
    onError: (error) => {
      if (unauthorized(error)) {
        setExpired(true);
        void client.cancelQueries({ queryKey });
      }
    },
  });
  const deadline = trial.data?.billing?.order?.deadline;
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
  const remaining = deadline ? Math.max(0, Math.ceil((Date.parse(deadline) - Math.max(now, Date.now())) / 1_000)) : 0;
  return { trial, activation, expired, online, remaining, quota: quota.isError && online ? null : quota.data };
}
