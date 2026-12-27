import type { TrialStatus } from '@graphite/shared';

export class MiniappError extends Error {
  constructor(readonly status: number) {
    super(status === 401
      ? 'Откройте Graphite заново из Telegram.'
      : 'Не удалось получить данные. Попробуйте ещё раз.');
  }
}

export async function fetchTrial(initData: string, method: 'GET' | 'POST'): Promise<TrialStatus> {
  const path = method === 'POST' ? '/api/miniapp/trial' : '/api/miniapp';
  const response = await fetch(path, {
    method,
    headers: { Authorization: `tma ${initData}` },
    cache: 'no-store',
  });
  if (!response.ok) {
    throw new MiniappError(response.status);
  }

  const body: unknown = await response.json();
  if (body && typeof body === 'object' && 'status' in body) {
    const { status } = body;
    if (status === 'available' || status === 'pending' || status === 'failed') {
      return { status };
    }
    if (
      'expiresAt' in body && typeof body.expiresAt === 'string' &&
      Number.isFinite(Date.parse(body.expiresAt))
    ) {
      if (status === 'expired') {
        return { status, expiresAt: body.expiresAt };
      }
      if (status === 'issued' && 'subscriptionUrl' in body && typeof body.subscriptionUrl === 'string') {
        const url = new URL(body.subscriptionUrl);
        if (url.protocol === 'https:' && !url.username && !url.password) {
          return { status, expiresAt: body.expiresAt, subscriptionUrl: body.subscriptionUrl };
        }
      }
    }
  }
  throw new MiniappError(502);
}
