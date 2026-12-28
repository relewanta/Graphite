export interface Session { login: string; csrf: string }
export interface UserMatch { userId: string; telegramId: string; username: string | null }
export interface Order {
  id: string; state: string; kind: string; amountKopecks: number; createdAt: string;
  payment: { id: string; status: string } | null;
}
export interface UserCard {
  telegramId: string;
  username: string | null;
  access: {
    issued: boolean; state: string; active: boolean; expiresAt: string | null;
    paidUntil: string | null; manualUntil: string | null; confirmedDeviceLimit: number;
  } | null;
  white: {
    targetBytes: string; deviceLimit: number | null; pending: boolean;
    quota: { remainingBytes: number; limitBytes: number } | null;
  } | null;
  payments: Order[];
}
export interface Problem {
  id: string; telegramId: string; state: string; amountKopecks: number;
  reasons: { kind: string; text: string; resolved: boolean }[];
}
export interface Audit {
  id: string; actor: string; target: string; action: string; result: string; createdAt: string; detail: unknown;
}
export interface Campaign {
  id: string; audience: string; mediaType: string | null; fileId: string | null; testState: string | null;
  launchedAt: string | null; createdAt: string; pending: number; sent: number; failed: number; unknown: number;
}

export class ApiError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export function api(session: Session | null, onExpired?: () => void) {
  return async function request<T>(path: string, method: 'GET' | 'POST' = 'GET', data?: unknown): Promise<T> {
    const headers = new Headers();
    if (method === 'POST' && session) headers.set('X-CSRF-Token', session.csrf);
    const form = data instanceof FormData;
    if (method === 'POST' && !form) headers.set('Content-Type', 'application/json');
    const response = await fetch(`/api/admin/${path}`, {
      method, headers, body: method === 'POST' ? form ? data : JSON.stringify(data ?? {}) : undefined,
    });
    if (!response.ok) {
      if (response.status === 401) onExpired?.();
      const body: unknown = await response.json().catch(() => null);
      const message = body && typeof body === 'object' && 'message' in body && typeof body.message === 'string'
        ? body.message : '';
      throw new ApiError(response.status, response.status === 413 ? 'Файл превышает лимит загрузки.'
        : response.status >= 500 ? 'Сервис временно недоступен. Повторите позже.'
        : message || 'Запрос не выполнен.');
    }
    return await response.json() as T;
  };
}

export type Request = ReturnType<typeof api>;
export const errorText = (error: unknown) => error instanceof Error ? error.message : 'Запрос не выполнен.';
export const formattedDate = (date: string | null) => date ? `${date.slice(0, 16).replace('T', ' ')} UTC` : '—';
export const rubles = (kopecks: number) => new Intl.NumberFormat('ru', { style: 'currency', currency: 'RUB' }).format(kopecks / 100);
export const gigabytes = (bytes: string | number) => `${new Intl.NumberFormat('ru', { maximumFractionDigits: 2 }).format(Number(bytes) / 1_073_741_824)} ГБ`;

export function orderState(state: string) {
  const labels: Record<string, string> = {
    CREATING: 'Создаётся', WAITING: 'Ожидает оплаты', CLOSING: 'На закрытии', UNKNOWN: 'Статус неизвестен',
    CLOSED: 'Закрыт', PAID: 'Оплачен', REVIEW: 'Требует разбора',
  };
  return labels[state] ?? state;
}
