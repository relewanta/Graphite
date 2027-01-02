import { useRef } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { MiniappStatus } from '@graphite/shared';
import { miniappKeys } from './miniapp-refresh';
import type { RefreshMiniapp } from './miniapp-refresh';
import { changeAccess, fetchAccessOperation, fetchAttachedDevices, MiniappError } from './trial-api';

export function useAccessOperations(
  initData: string, active: boolean, enabled: boolean, refresh: RefreshMiniapp, onError: (error: unknown) => void,
) {
  const client = useQueryClient();
  const keys = miniappKeys(initData);
  const attempted = useRef<{ id: string; deviceId: string | null } | null>(null);
  const devices = useQuery({
    queryKey: keys.devices,
    queryFn: ({ signal }) => fetchAttachedDevices(initData, signal).catch((error: unknown) => {
      onError(error);
      throw error;
    }),
    retry: false,
    enabled: enabled && active,
  });
  const operation = useQuery({
    queryKey: keys.operation,
    enabled,
    queryFn: ({ signal }) => {
      const current = client.getQueryData<Awaited<ReturnType<typeof fetchAccessOperation>>>(keys.operation);
      return fetchAccessOperation(initData, current?.status === 'pending' ? current.id : undefined, signal).catch((error: unknown) => {
        onError(error);
        throw error;
      });
    },
    retry: false,
  });
  const change = useMutation({
    mutationFn: (deviceId: string | null) => {
      if (!attempted.current || attempted.current.deviceId !== deviceId) {
        attempted.current = { id: crypto.randomUUID(), deviceId };
      }
      return changeAccess(initData, attempted.current.id, deviceId);
    },
    onSuccess: async (accepted) => {
      attempted.current = null;
      await client.cancelQueries({ queryKey: keys.operation });
      if (accepted.kind === 'rotate') {
        await client.cancelQueries({ queryKey: keys.status });
        client.setQueryData<MiniappStatus>(keys.status, (data) => data && {
          ...data, access: { status: 'rotating' },
        });
      }
      client.setQueryData(keys.operation, accepted);
    },
    onError: (error) => {
      if (error instanceof MiniappError && error.status < 500) attempted.current = null;
      onError(error);
    },
    onSettled: async (_data, error) => {
      if (!(error instanceof MiniappError && error.status === 401)) await refresh('all', true);
    },
  });
  return { devices, operation, change };
}
