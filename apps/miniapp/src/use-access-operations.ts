import { useEffect, useRef } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { MiniappStatus } from '@graphite/shared';
import { changeAccess, fetchAccessOperation, fetchAttachedDevices, MiniappError } from './trial-api';

export function useAccessOperations(initData: string, active: boolean, enabled: boolean) {
  const client = useQueryClient();
  const subscriptionKey = ['subscription', initData];
  const devicesKey = ['attached-devices', initData];
  const operationKey = ['access-operation', initData];
  const attempted = useRef<{ id: string; deviceId: string | null } | null>(null);
  const devices = useQuery({
    queryKey: devicesKey,
    queryFn: () => fetchAttachedDevices(initData),
    retry: false,
    enabled: enabled && active,
  });
  const operation = useQuery({
    queryKey: operationKey,
    enabled,
    queryFn: async () => {
      const current = client.getQueryData<Awaited<ReturnType<typeof fetchAccessOperation>>>(operationKey);
      return fetchAccessOperation(initData, current?.status === 'pending' ? current.id : undefined);
    },
    refetchInterval: ({ state }) => state.data?.status === 'pending' ? 1_000 : false,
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
      await client.cancelQueries({ queryKey: operationKey });
      if (accepted.kind === 'rotate') {
        await client.cancelQueries({ queryKey: subscriptionKey });
        client.setQueryData<MiniappStatus>(subscriptionKey, (data) => data && {
          ...data, access: { status: 'rotating' },
        });
      }
      client.setQueryData(operationKey, accepted);
    },
    onError: (error) => {
      if (error instanceof MiniappError && error.status < 500) attempted.current = null;
      void client.invalidateQueries({ queryKey: operationKey });
      void client.invalidateQueries({ queryKey: subscriptionKey });
    },
  });
  const result = operation.data;
  useEffect(() => {
    if (result?.status !== 'completed') return;
    void client.invalidateQueries({ queryKey: ['attached-devices', initData] });
    void client.invalidateQueries({ queryKey: ['subscription', initData] });
  }, [client, initData, result]);
  return { devices, operation, change };
}
