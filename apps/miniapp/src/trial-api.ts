import type { AccessStatus, BillingOrder, MiniappStatus } from '@graphite/shared';

const checkFailed = 'Не удалось проверить оплату. Счёт не изменён — попробуйте ещё раз';

export class MiniappError extends Error {
  constructor(readonly status: number, check = false) {
    super(status === 401
      ? 'Откройте Graphite заново из Telegram.'
      : status === 429 ? 'За последний час уже создано пять счетов. Попробуйте позже.'
        : check ? checkFailed : 'Не удалось обновить данные. Попробуйте ещё раз.');
  }
}

async function request(initData: string, path: string, method: 'GET' | 'POST', check = false): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(`/api/miniapp${path}`, {
      method, headers: { Authorization: `tma ${initData}` }, cache: 'no-store',
    });
  } catch {
    throw new MiniappError(503, check);
  }
  if (!response.ok) throw new MiniappError(response.status, check);
  try {
    return await response.json();
  } catch {
    throw new MiniappError(502, check);
  }
}

function access(body: unknown): AccessStatus {
  if (body && typeof body === 'object' && 'status' in body) {
    const { status } = body;
    if (status === 'available' || status === 'pending' || status === 'failed' || status === 'updating') {
      return { status };
    }
    const paid = 'paid' in body && body.paid === true;
    if ('expiresAt' in body && typeof body.expiresAt === 'string' && Number.isFinite(Date.parse(body.expiresAt))) {
      if (status === 'expired') return { status, expiresAt: body.expiresAt, paid };
      if (status === 'issued' && 'subscriptionUrl' in body && typeof body.subscriptionUrl === 'string') {
        const url = URL.parse(body.subscriptionUrl);
        if (url?.protocol === 'https:' && !url.username && !url.password) {
          return { status, expiresAt: body.expiresAt, subscriptionUrl: body.subscriptionUrl, paid };
        }
      }
    }
  }
  throw new MiniappError(502);
}

function order(body: unknown, check = false): BillingOrder {
  if (body && typeof body === 'object') {
    const data: Record<string, unknown> = Object.fromEntries(Object.entries(body));
    const { id, state, amountKopecks, url, deadline, canCancel, transactionPending } = data;
    const parsedUrl = typeof url === 'string' ? URL.parse(url) : null;
    if (
      typeof id === 'string' && /^[a-f\d-]{36}$/i.test(id) &&
      (state === 'CREATING' || state === 'WAITING' || state === 'CLOSING' || state === 'UNKNOWN' ||
        state === 'CLOSED' || state === 'PAID' || state === 'REVIEW') &&
      typeof amountKopecks === 'number' && Number.isSafeInteger(amountKopecks) && amountKopecks > 0 &&
      (url === null || (typeof url === 'string' && parsedUrl?.protocol === 'https:' &&
        !parsedUrl.username && !parsedUrl.password)) &&
      (deadline === null || (typeof deadline === 'string' && Number.isFinite(Date.parse(deadline)))) &&
      typeof canCancel === 'boolean' && typeof transactionPending === 'boolean'
    ) return { id, state, amountKopecks, url, deadline, canCancel, transactionPending };
  }
  throw new MiniappError(502, check);
}

export async function fetchStatus(initData: string): Promise<MiniappStatus> {
  const data = await request(initData, '', 'GET');
  if (data && typeof data === 'object' && 'access' in data && 'billing' in data) {
    const billing = data.billing;
    if (billing && typeof billing === 'object' && 'priceKopecks' in billing &&
      typeof billing.priceKopecks === 'number' && Number.isSafeInteger(billing.priceKopecks) &&
      billing.priceKopecks > 0 && 'order' in billing) {
      return {
        access: access(data.access),
        billing: { priceKopecks: billing.priceKopecks, order: billing.order === null ? null : order(billing.order) },
      };
    }
    throw new MiniappError(502);
  }
  return { access: access(data), billing: null };
}

export function activateTrial(initData: string) {
  return request(initData, '/trial', 'POST').then(() => null);
}

export async function changeOrder(initData: string, action: OrderAction) {
  const path = action.type === 'renewal' ? '/renewal' : `/orders/${encodeURIComponent(action.id)}/${action.type}`;
  return order(await request(initData, path, 'POST', action.type === 'check'), action.type === 'check');
}

export type OrderAction = { type: 'renewal' } | { type: 'check' | 'cancel' | 'replace'; id: string };
