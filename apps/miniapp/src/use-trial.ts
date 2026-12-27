import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { activateTrial, changeOrder, fetchStatus, MiniappError } from './trial-api';
import type { OrderAction } from './trial-api';

function unauthorized(error: unknown) {
  return error instanceof MiniappError && error.status === 401;
}

export function useTrial(initData: string) {
  const client = useQueryClient();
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
      if (state.data?.billing?.order || access?.status === 'pending' || access?.status === 'updating') return 2_000;
      if (access?.status === 'issued' && Date.parse(access.expiresAt) > Date.now()) {
        return Math.max(1_000, Math.min(60_000, Date.parse(access.expiresAt) - Date.now()));
      }
      return false;
    },
  });
  const activation = useMutation({
    mutationFn: (action: OrderAction | { type: 'trial' }) => action.type === 'trial'
      ? activateTrial(initData)
      : changeOrder(initData, action),
    onSuccess: () => client.invalidateQueries({ queryKey }, { cancelRefetch: true }),
    onError: (error) => {
      if (unauthorized(error)) {
        setExpired(true);
        void client.cancelQueries({ queryKey });
      }
    },
  });
  return { trial, activation, expired };
}
