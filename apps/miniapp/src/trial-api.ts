import type { AccessStatus, BillingOrder, BillingResult, DeviceStatus, MiniappStatus, ProfileHistory, WhiteQuota } from '@graphite/shared';

const checkFailed = 'Не удалось проверить оплату. Счёт не изменён — попробуйте ещё раз';

export class MiniappError extends Error {
  constructor(readonly status: number, check = false, conflict?: string) {
    super(status === 401
      ? 'Откройте Graphite заново из Telegram.'
      : status === 409 ? conflict ?? 'Не удалось выполнить действие. Обновите данные и попробуйте ещё раз.'
        : status === 404 && conflict ? conflict
        : status === 429 ? conflict ?? 'За последний час уже создано пять счетов. Попробуйте позже.'
        : check ? checkFailed : 'Не удалось обновить данные. Попробуйте ещё раз.');
  }
}

async function request(initData: string, path: string, method: 'GET' | 'POST', check = false, body?: object, signal?: AbortSignal): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(`/api/miniapp${path}`, {
      method,
      headers: { Authorization: `tma ${initData}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined, cache: 'no-store', signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new MiniappError(503, check);
  }
  if (!response.ok) {
    const deviceOperation = path.includes('/detach/') || path.startsWith('/subscription/rotate/');
    const includeMessage = response.status === 409 || (deviceOperation && [404, 429].includes(response.status));
    const error: unknown = includeMessage ? await response.json().catch(() => null) : null;
    const message = error && typeof error === 'object' && 'message' in error && typeof error.message === 'string'
      ? error.message : undefined;
    const retryAt = error && typeof error === 'object' && 'retryAt' in error && typeof error.retryAt === 'string'
      ? Date.parse(error.retryAt) : NaN;
    const hint = message && Number.isFinite(retryAt)
      ? `${message} Повторите после ${new Date(retryAt).toLocaleString('ru')}.` : message;
    throw new MiniappError(response.status, check, hint);
  }
  try {
    return await response.json();
  } catch {
    throw new MiniappError(502, check);
  }
}

function isSafeHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch {
    return false;
  }
}

function access(body: unknown): AccessStatus {
  if (body && typeof body === 'object' && 'status' in body) {
    const { status } = body;
    if (status === 'available' && 'deviceLimit' in body && positiveInteger(body.deviceLimit)) {
      return { status, deviceLimit: body.deviceLimit };
    }
    if (status === 'pending' || status === 'failed' || status === 'updating' || status === 'rotating') {
      return { status };
    }
    const paid = 'paid' in body && body.paid === true;
    if ('expiresAt' in body && typeof body.expiresAt === 'string' && Number.isFinite(Date.parse(body.expiresAt))) {
      if (status === 'expired') return { status, expiresAt: body.expiresAt, paid };
      if (status === 'issued' && 'subscriptionUrl' in body && typeof body.subscriptionUrl === 'string' &&
          isSafeHttpsUrl(body.subscriptionUrl)) {
        return { status, expiresAt: body.expiresAt, subscriptionUrl: body.subscriptionUrl, paid };
      }
    }
  }
  throw new MiniappError(502);
}

function orderDetails(data: Record<string, unknown>): Pick<BillingOrder, 'id' | 'kind' | 'state' | 'amountKopecks' | 'trafficBytes'> | null {
  const { id, kind, state, amountKopecks, trafficBytes } = data;
  if ((kind === 'SUBSCRIPTION' || kind === 'TRAFFIC_PACKAGE' || kind === 'DEVICE_ADDON' || kind === undefined) &&
      typeof id === 'string' && /^[a-f\d-]{36}$/i.test(id) &&
      (state === 'CREATING' || state === 'WAITING' || state === 'CLOSING' || state === 'UNKNOWN' ||
        state === 'CLOSED' || state === 'PAID' || state === 'REVIEW') &&
      positiveInteger(amountKopecks) && (trafficBytes === undefined || positiveInteger(trafficBytes))) {
    return { id, kind: kind ?? 'SUBSCRIPTION', state, amountKopecks, trafficBytes };
  }
  return null;
}

function order(body: unknown, check = false): BillingOrder {
  if (body && typeof body === 'object') {
    const data: Record<string, unknown> = Object.fromEntries(Object.entries(body));
    const details = orderDetails(data);
    const { url, deadline, canCancel, transactionPending } = data;
    if (details &&
      (url === null || (typeof url === 'string' && isSafeHttpsUrl(url))) &&
      (deadline === null || (typeof deadline === 'string' && Number.isFinite(Date.parse(deadline)))) &&
      typeof canCancel === 'boolean' && typeof transactionPending === 'boolean'
    ) return { ...details, url, deadline, canCancel, transactionPending };
  }
  throw new MiniappError(502, check);
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function billingResult(body: unknown): BillingResult | null {
  if (body === undefined || body === null) return null;
  if (typeof body === 'object') {
    const data: Record<string, unknown> = Object.fromEntries(Object.entries(body));
    const details = orderDetails(data);
    const { paymentConfirmed, fulfillment, expired } = data;
    if (details && typeof paymentConfirmed === 'boolean' && typeof expired === 'boolean' &&
        (fulfillment === null || fulfillment === 'pending' || fulfillment === 'issued' || fulfillment === 'review')) {
      return { ...details, paymentConfirmed, fulfillment, expired };
    }
  }
  throw new MiniappError(502);
}

function whiteStatus(value: unknown): MiniappStatus['white'] {
  if (value === undefined) return undefined;
  if (value && typeof value === 'object') {
    const data: Record<string, unknown> = Object.fromEntries(Object.entries(value));
    const { status, revision, packages, canBuy } = data;
    const offers = packages === undefined && 'package' in data
      ? data.package === null ? [] : [data.package]
      : packages;
    if ((status === 'unissued' || status === 'updating' || status === 'issued') && typeof canBuy === 'boolean' &&
        (revision === undefined || positiveInteger(revision)) &&
        Array.isArray(offers)) {
      return {
        status, canBuy, packages: (offers as unknown[]).map((offer) => {
          if (!offer || typeof offer !== 'object' || !('bytes' in offer) || !positiveInteger(offer.bytes) ||
            !('priceKopecks' in offer) || !positiveInteger(offer.priceKopecks)) throw new MiniappError(502);
          return { bytes: offer.bytes, priceKopecks: offer.priceKopecks };
        }),
        ...(positiveInteger(revision) ? { revision } : {}),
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
  if ((limit !== 1 && !deviceLimit(limit)) || !deviceLimit(renewalDevices) || !Array.isArray(offers) ||
      (nextLimit !== 1 && !deviceLimit(nextLimit)) ||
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

export async function fetchStatus(initData: string, signal?: AbortSignal): Promise<MiniappStatus> {
  const data = await request(initData, '?onboarding=1', 'GET', false, undefined, signal);
  if (data && typeof data === 'object' && 'access' in data && 'billing' in data) {
    const billing = data.billing;
    const onboarding = 'onboardingDone' in data && typeof data.onboardingDone === 'boolean'
      ? { onboardingDone: data.onboardingDone } : {};
    if (billing === null) {
      return { ...onboarding, access: access(data.access), billing, white: whiteStatus('white' in data ? data.white : undefined) };
    }
    if (billing && typeof billing === 'object' && 'priceKopecks' in billing &&
        positiveInteger(billing.priceKopecks) && 'order' in billing) {
      return {
        ...onboarding,
        access: access(data.access),
        billing: {
          priceKopecks: billing.priceKopecks, order: billing.order === null ? null : order(billing.order),
          result: billingResult('result' in billing ? billing.result : null),
          devices: deviceStatus('devices' in billing ? billing.devices : undefined),
        },
        white: whiteStatus('white' in data ? data.white : undefined),
      };
    }
    throw new MiniappError(502);
  }
  return { access: access(data), billing: null };
}

export async function completeOnboarding(initData: string) {
  const data = await request(initData, '/onboarding/complete', 'POST');
  if (!data || typeof data !== 'object' || !('onboardingDone' in data) || data.onboardingDone !== true) {
    throw new MiniappError(502);
  }
}

function timestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

export async function fetchHistory(initData: string, signal?: AbortSignal): Promise<ProfileHistory> {
  const data = await request(initData, '/history', 'GET', false, undefined, signal);
  if (!data || typeof data !== 'object' || !('payments' in data) || !Array.isArray(data.payments) ||
      !('reminders' in data) || !Array.isArray(data.reminders)) throw new MiniappError(502);
  const payments = (data.payments as unknown[]).map<ProfileHistory['payments'][number]>((entry) => {
    const result = billingResult(entry);
    if (!result || !entry || typeof entry !== 'object' || !('createdAt' in entry) || !timestamp(entry.createdAt) ||
        !('refund' in entry) || (entry.refund !== null && entry.refund !== 'partial' && entry.refund !== 'chargeback')) {
      throw new MiniappError(502);
    }
    return { ...result, createdAt: entry.createdAt, refund: entry.refund };
  });
  const reminders = (data.reminders as unknown[]).map((entry) => {
    if (!entry || typeof entry !== 'object' || !('days' in entry) || !positiveInteger(entry.days) ||
        !('expiresAt' in entry) || !timestamp(entry.expiresAt) ||
        !('sentAt' in entry) || (entry.sentAt !== null && !timestamp(entry.sentAt))) throw new MiniappError(502);
    return { days: entry.days, expiresAt: entry.expiresAt, sentAt: entry.sentAt };
  });
  return { payments, reminders };
}

export async function fetchWhiteQuota(initData: string, signal?: AbortSignal): Promise<WhiteQuota | null> {
  const data = await request(initData, '/white-traffic', 'GET', false, undefined, signal);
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
  if (action.type === 'white-package') return order(await request(initData, '/white-traffic/package', 'POST', false, { bytes: action.bytes }));
  if (action.type === 'reduce-devices') {
    await request(initData, '/devices/reduction', 'POST', false, { limit: action.limit });
    return null;
  }
  const path = action.type === 'renewal' ? '/renewal' : `/orders/${encodeURIComponent(action.id)}/${action.type}`;
  return order(await request(initData, path, 'POST', action.type === 'check'), action.type === 'check');
}

export type OrderAction = { type: 'buy-devices'; quantity: number } | { type: 'reduce-devices'; limit: number | null } | { type: 'renewal' } | { type: 'white-package'; bytes: number } | { type: 'check' | 'cancel' | 'replace'; id: string };


interface AttachedDevice {
  id: string;
  platform: string | null;
  osVersion: string | null;
  model: string | null;
  client: string | null;
}

function attachedDevice(value: unknown): value is AttachedDevice {
  if (!value || typeof value !== 'object' || !('id' in value) ||
      typeof value.id !== 'string' || !/^[\w-]{43}$/.test(value.id)) return false;
  return ['platform', 'osVersion', 'model', 'client'].every((key) => {
    const field = Object.getOwnPropertyDescriptor(value, key)?.value as unknown;
    return field === null || typeof field === 'string';
  });
}

export async function fetchAttachedDevices(initData: string, signal?: AbortSignal) {
  const value = await request(initData, '/devices', 'GET', false, undefined, signal);
  if (!value || typeof value !== 'object' || !('limit' in value) || !positiveInteger(value.limit) ||
      !('devices' in value) || !Array.isArray(value.devices) || !value.devices.every(attachedDevice)) {
    throw new MiniappError(502);
  }
  return { limit: value.limit, devices: value.devices as AttachedDevice[] };
}

function accessOperation(value: unknown) {
  if (!value || typeof value !== 'object' || !('id' in value) || typeof value.id !== 'string' ||
      !('kind' in value) || (value.kind !== 'detach' && value.kind !== 'rotate') ||
      !('status' in value) || (value.status !== 'pending' && value.status !== 'completed')) {
    throw new MiniappError(502);
  }
  return { id: value.id, kind: value.kind, status: value.status };
}

export async function fetchAccessOperation(initData: string, id?: string, signal?: AbortSignal) {
  const value = await request(initData, id ? `/access-operations/${encodeURIComponent(id)}` : '/access-operations', 'GET', false, undefined, signal);
  return value === null ? null : accessOperation(value);
}

export async function changeAccess(initData: string, id: string, deviceId: string | null) {
  const path = deviceId ? `/devices/${encodeURIComponent(deviceId)}/detach/${id}` : `/subscription/rotate/${id}`;
  return accessOperation(await request(initData, path, 'POST', false, deviceId ? undefined : { confirmed: true }));
}
