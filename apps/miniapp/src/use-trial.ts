import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { fetchTrial, MiniappError } from './trial-api';

export function useTrial(initData: string) {
  const client = useQueryClient();
  const queryKey = ['trial'] as const;
  const trial = useQuery({
    queryKey,
    queryFn: () => fetchTrial(initData, 'GET'),
    retry: (count, error) => !(error instanceof MiniappError && error.status === 401) && count < 1,
    refetchInterval: ({ state }) => {
      if (state.error instanceof MiniappError && state.error.status === 401) return false;
      if (state.data?.status === 'pending') return 2_000;
      if (state.data?.status === 'issued') {
        return Math.max(1_000, Date.parse(state.data.expiresAt) - Date.now());
      }
      return false;
    },
  });
  const activation = useMutation({
    mutationFn: () => fetchTrial(initData, 'POST'),
    onSuccess: async (status) => {
      await client.cancelQueries({ queryKey });
      client.setQueryData(queryKey, status);
      if (status.status === 'pending') {
        await client.invalidateQueries({ queryKey });
      }
    },
  });
  return { trial, activation };
}
