import type { AccessStatus, BillingOrder, DeviceStatus, MiniappStatus, WhiteQuota } from '@graphite/shared';

const checkFailed = 'Не удалось проверить оплату. Счёт не изменён — попробуйте ещё раз';

export class MiniappError extends Error {
  constructor(readonly status: number, check = false, conflict?: string) {
    super(status === 401
      ? 'Откройте Graphite заново из Telegram.'
      : status === 409 ? conflict ?? 'Не удалось выполнить действие. Обновите данные и попробуйте ещё раз.'
        : status === 429 ? 'За последний час уже создано пять счетов. Попробуйте позже.'
        : check ? checkFailed : 'Не удалось обновить данные. Попробуйте ещё раз.');
  }
}

async function request(initData: string, path: string, method: 'GET' | 'POST', check = false, body?: object): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(`/api/miniapp${path}`, {
      method,
      headers: { Authorization: `tma ${initData}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined, cache: 'no-store',
    });
  } catch {
    throw new MiniappError(503, check);
  }
  if (!response.ok) {
    const error: unknown = response.status === 409 ? await response.json().catch(() => null) : null;
    const message = error && typeof error === 'object' && 'message' in error && typeof error.message === 'string'
      ? error.message : undefined;
    throw new MiniappError(response.status, check, message);
  }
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
    const { id, kind, state, amountKopecks, url, deadline, canCancel, transactionPending } = data;
    const parsedUrl = typeof url === 'string' ? URL.parse(url) : null;
    if (
      (kind === 'SUBSCRIPTION' || kind === 'TRAFFIC_PACKAGE' || kind === 'DEVICE_ADDON' || kind === undefined) &&
      typeof id === 'string' && /^[a-f\d-]{36}$/i.test(id) &&
      (state === 'CREATING' || state === 'WAITING' || state === 'CLOSING' || state === 'UNKNOWN' ||
        state === 'CLOSED' || state === 'PAID' || state === 'REVIEW') &&
      typeof amountKopecks === 'number' && Number.isSafeInteger(amountKopecks) && amountKopecks > 0 &&
      (url === null || (typeof url === 'string' && parsedUrl?.protocol === 'https:' &&
        !parsedUrl.username && !parsedUrl.password)) &&
      (deadline === null || (typeof deadline === 'string' && Number.isFinite(Date.parse(deadline)))) &&
      typeof canCancel === 'boolean' && typeof transactionPending === 'boolean'
    ) return { id, kind: kind ?? 'SUBSCRIPTION', state, amountKopecks, url, deadline, canCancel, transactionPending };
  }
  throw new MiniappError(502, check);
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function whiteStatus(value: unknown): MiniappStatus['white'] {
  if (value === undefined) return undefined;
  if (value && typeof value === 'object') {
    const data: Record<string, unknown> = Object.fromEntries(Object.entries(value));
    const { status, subscriptionUrl, revision, package: offer, canBuy } = data;
    const url = typeof subscriptionUrl === 'string' ? URL.parse(subscriptionUrl) : null;
    const whitePackage = offer && typeof offer === 'object' && 'bytes' in offer && positiveInteger(offer.bytes) &&
      'priceKopecks' in offer && positiveInteger(offer.priceKopecks)
      ? { bytes: offer.bytes, priceKopecks: offer.priceKopecks }
      : null;
    if ((status === 'unissued' || status === 'updating' || status === 'issued') && typeof canBuy === 'boolean' &&
        ((subscriptionUrl === undefined && revision === undefined) ||
          (typeof subscriptionUrl === 'string' && url?.protocol === 'https:' && !url.username && !url.password &&
            positiveInteger(revision))) &&
        (offer === null || whitePackage)) {
      return {
        status, canBuy, package: whitePackage,
        ...(typeof subscriptionUrl === 'string' && positiveInteger(revision) ? { subscriptionUrl, revision } : {}),
      };
    }
  }
  throw new MiniappError(502);
}

function deviceLimit(value: unknown): value is number {
  return positiveInteger(value) && value >= 3 && value <= 10;
}

function deviceStatus(input: unknown): DeviceStatus | undefined {
  if (input === undefined) return undefined;
  if (!input || typeof input !== 'object') throw new MiniappError(502);
  const data: Record<string, unknown> = Object.fromEntries(Object.entries(input));
  const { limit, renewalDevices, offers, nextLimit, canReduce, requestedLimit, scheduled, updating } = data;
  if (!deviceLimit(limit) || !deviceLimit(renewalDevices) || !Array.isArray(offers) || !deviceLimit(nextLimit) ||
      typeof canReduce !== 'boolean' || (requestedLimit !== null && !deviceLimit(requestedLimit)) ||
      typeof updating !== 'boolean') throw new MiniappError(502);
  const parsedOffers = (offers as unknown[]).map((offer) => {
    if (!offer || typeof offer !== 'object' || !('quantity' in offer) || !positiveInteger(offer.quantity) ||
        offer.quantity > 7 || !('amountKopecks' in offer) || !positiveInteger(offer.amountKopecks) ||
        !('renewalKopecks' in offer) || !positiveInteger(offer.renewalKopecks)) throw new MiniappError(502);
    return { quantity: offer.quantity, amountKopecks: offer.amountKopecks, renewalKopecks: offer.renewalKopecks };
  });
  let parsedSchedule: DeviceStatus['scheduled'] = null;
  if (scheduled !== null) {
    if (!scheduled || typeof scheduled !== 'object' || !('limit' in scheduled) || !deviceLimit(scheduled.limit) ||
        !('startsAt' in scheduled) || typeof scheduled.startsAt !== 'string' || !Number.isFinite(Date.parse(scheduled.startsAt))) {
      throw new MiniappError(502);
    }
    parsedSchedule = { limit: scheduled.limit, startsAt: scheduled.startsAt };
  }
  return { limit, renewalDevices, offers: parsedOffers, nextLimit, canReduce, requestedLimit, scheduled: parsedSchedule, updating };
}

export async function fetchStatus(initData: string): Promise<MiniappStatus> {
  const data = await request(initData, '', 'GET');
  if (data && typeof data === 'object' && 'access' in data && 'billing' in data) {
    const billing = data.billing;
    if (billing === null) {
      return { access: access(data.access), billing, white: whiteStatus('white' in data ? data.white : undefined) };
    }
    if (billing && typeof billing === 'object' && 'priceKopecks' in billing &&
        positiveInteger(billing.priceKopecks) && 'order' in billing) {
      return {
        access: access(data.access),
        billing: {
          priceKopecks: billing.priceKopecks, order: billing.order === null ? null : order(billing.order),
          devices: deviceStatus('devices' in billing ? billing.devices : undefined),
        },
        white: whiteStatus('white' in data ? data.white : undefined),
      };
    }
    throw new MiniappError(502);
  }
  return { access: access(data), billing: null };
}

export async function fetchWhiteQuota(initData: string): Promise<WhiteQuota | null> {
  const data = await request(initData, '/white-traffic', 'GET');
  if (data && typeof data === 'object' && 'quota' in data) {
    const quota = data.quota;
    if (quota === null) return null;
    if (quota && typeof quota === 'object' && 'limitBytes' in quota && positiveInteger(quota.limitBytes) &&
        'remainingBytes' in quota && typeof quota.remainingBytes === 'number' && Number.isSafeInteger(quota.remainingBytes) &&
        quota.remainingBytes >= 0 && quota.remainingBytes <= quota.limitBytes) {
      return { limitBytes: quota.limitBytes, remainingBytes: quota.remainingBytes };
    }
  }
  throw new MiniappError(502);
}

export function activateTrial(initData: string) {
  return request(initData, '/trial', 'POST').then(() => null);
}

export async function changeOrder(initData: string, action: OrderAction) {
  if (action.type === 'buy-devices') return order(await request(initData, '/devices/purchase', 'POST', false, { quantity: action.quantity }));
  if (action.type === 'reduce-devices') {
    await request(initData, '/devices/reduction', 'POST', false, { limit: action.limit });
    return null;
  }
  const path = action.type === 'renewal' ? '/renewal' : action.type === 'white-package' ? '/white-traffic/package' : `/orders/${encodeURIComponent(action.id)}/${action.type}`;
  return order(await request(initData, path, 'POST', action.type === 'check'), action.type === 'check');
}

export type OrderAction = { type: 'buy-devices'; quantity: number } | { type: 'reduce-devices'; limit: number | null } | { type: 'renewal' } | { type: 'white-package' } | { type: 'check' | 'cancel' | 'replace'; id: string };
