import { parseKopecks } from './billing-values.js';

export const uuidPattern = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;

export interface PaymentLink {
  id: string;
  url: string;
  active: boolean;
  revision: string;
  expiresAt: Date;
  orderId: string;
  payload: string;
  usageMode: number;
  paymentMode: number;
  paymentMethod: number;
  currency: string;
  minAmount: number | null;
  maxAmount: number | null;
  consumedTransactionId: string | null;
  transactionsCount: number | null;
}

export interface LinkTransaction {
  id: string;
  paymentLinkId: string;
}

export interface PaymentStatus {
  id: string;
  status: string;
  amountKopecks: number | null;
  currency: string;
  paymentMethod: string;
  payload: string;
  remainingMs: number | null;
}

export interface Platega {
  createLink(body: string, key: string): Promise<PaymentLink>;
  getLink(id: string): Promise<PaymentLink>;
  transactions(id: string): Promise<LinkTransaction[]>;
  deactivate(id: string, revision: string): Promise<void>;
  transaction(id: string): Promise<PaymentStatus>;
}

export class PlategaError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly revisionConflict = false,
    readonly invalidData = false,
  ) {
    super(message);
  }
}

function invalidResponse(): never {
  throw new PlategaError('Неожиданные данные API Platega', false, false, true);
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalidResponse();
  return Object.fromEntries(Object.entries(value));
}

function string(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) invalidResponse();
  return value;
}

function integer(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) invalidResponse();
  return value;
}

function uuid(value: unknown): string {
  if (typeof value !== 'string' || !uuidPattern.test(value)) invalidResponse();
  return value.toLowerCase();
}

function parseLink(value: unknown): PaymentLink {
  const data = record(value);
  const url = URL.parse(string(data.url));
  const expiresAt = new Date(string(data.expiresAt));
  if (
    !url || url.protocol !== 'https:' || url.username || url.password ||
    !Number.isFinite(expiresAt.getTime()) || typeof data.active !== 'boolean'
  ) invalidResponse();
  return {
    id: uuid(data.id), url: string(data.url), active: data.active, revision: string(data.revision),
    expiresAt, orderId: uuid(data.orderId), payload: string(data.payload),
    usageMode: integer(data.usageMode), paymentMode: integer(data.paymentMode),
    paymentMethod: integer(data.paymentMethod), currency: string(data.currency),
    minAmount: parseKopecks(data.minAmount), maxAmount: parseKopecks(data.maxAmount),
    consumedTransactionId: data.consumedTransactionId == null ? null : uuid(data.consumedTransactionId),
    transactionsCount: data.transactionsCount == null ? null : integer(data.transactionsCount),
  };
}

function remainingMs(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match = /^(?:(\d{1,4})\.)?(\d{2}):([0-5]\d):([0-5]\d)(?:\.\d+)?$/.exec(value);
  return match
    ? (((Number(match[1] ?? 0) * 24 + Number(match[2])) * 60 + Number(match[3])) * 60 + Number(match[4])) * 1_000
    : null;
}

export class PlategaClient implements Platega {
  constructor(
    private readonly config: { baseUrl: string; merchantId: string; secret: string },
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  async createLink(body: string, key: string): Promise<PaymentLink> {
    return parseLink(await this.request('/v2/payment-links', body, key));
  }

  async getLink(id: string): Promise<PaymentLink> {
    return parseLink(await this.request(`/v2/payment-links/${id}`));
  }

  async transactions(id: string): Promise<LinkTransaction[]> {
    const data = record(await this.request(`/v2/payment-links/${id}/transactions?page=1&pageSize=20`));
    const items: unknown = data.items;
    if (!Array.isArray(items) || integer(data.totalCount) !== items.length || items.length > 1) {
      invalidResponse();
    }
    return items.map((item: unknown) => {
      const row = record(item);
      return { id: uuid(row.id), paymentLinkId: uuid(row.paymentLinkId) };
    });
  }

  async deactivate(id: string, revision: string): Promise<void> {
    await this.request(`/v2/payment-links/${id}/deactivate`, JSON.stringify({ expectedRevision: revision }));
  }

  async transaction(id: string): Promise<PaymentStatus> {
    const data = record(await this.request(`/transaction/${id}`));
    const details = record(data.paymentDetails);
    return {
      id: uuid(data.id), status: string(data.status), payload: string(data.payload),
      amountKopecks: parseKopecks(details.amount), currency: string(details.currency),
      paymentMethod: string(data.paymentMethod), remainingMs: remainingMs(data.expiresIn),
    };
  }

  private async request(path: string, body?: string, key?: string): Promise<unknown> {
    const headers = {
      'X-MerchantId': this.config.merchantId,
      'X-Secret': this.config.secret,
      ...(key ? { 'Idempotency-Key': key } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    };
    let response: Response;
    try {
      response = await this.fetcher(new URL(path, this.config.baseUrl), {
        method: body ? 'POST' : 'GET', headers, body,
        signal: AbortSignal.timeout(5_000), redirect: 'error',
      });
    } catch {
      throw new PlategaError('Platega недоступна', true);
    }
    let data: unknown;
    try {
      data = await response.json();
    } catch {
      if (response.ok) throw new PlategaError('Не удалось прочитать ответ Platega', true);
    }
    if (!response.ok) {
      const info = data && typeof data === 'object' && !Array.isArray(data) ? record(data) : {};
      const rawCode = typeof info.code === 'string' ? info.code : '';
      const code = /^PaymentLink:[A-Z0-9_]+$/.test(rawCode) ? rawCode : '';
      const trace = typeof info.traceId === 'string' && /^[a-f\d-]{8,64}$/i.test(info.traceId) ? info.traceId : '';
      const reason = [`Platega HTTP ${response.status}`, code, trace].filter(Boolean).join(' ');
      throw new PlategaError(
        reason, response.status === 408 || response.status === 429 || response.status >= 500,
        response.status === 409 || code === 'PaymentLink:LINK_STATE_CHANGED',
      );
    }
    return data;
  }
}
