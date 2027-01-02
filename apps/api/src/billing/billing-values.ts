export const PLAN_DAYS = 30;
export const PLAN_DEVICES = 3;
export const LINK_LIFETIME_MS = 10 * 60_000;

export function formatKopecks(kopecks: number): string {
  return `${Math.floor(kopecks / 100)}.${String(kopecks % 100).padStart(2, '0')}`;
}

export function parseKopecks(value: unknown): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(String(value));
  if (!match) return null;
  const amount = Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
  return Number.isSafeInteger(amount) && amount > 0 ? amount : null;
}

export const MAX_DEVICES = 10;
const MIN_DEVICE_PAYMENT = 100;
const PERIOD_MS = BigInt(PLAN_DAYS * 86_400_000);

export function renewalPrice(basePrice: number, devicePrice: number, devices: number) {
  return basePrice + devicePrice * Math.max(0, devices - PLAN_DEVICES);
}

export function devicePurchasePrice(devicePrice: number, quantity: number, remainingMs: number) {
  const prorated = (BigInt(devicePrice) * BigInt(quantity) * BigInt(remainingMs) + PERIOD_MS - 1n) / PERIOD_MS;
  return Math.max(MIN_DEVICE_PAYMENT, Number(prorated));
}

export function daysForPayment(amount: number, price: number) {
  return Math.ceil(PLAN_DAYS * amount / price);
}

export function deviceFulfillment(quantity: number, current: number, amount: number, termActive: boolean) {
  const added = termActive ? Math.min(quantity, MAX_DEVICES - current) : 0;
  return { added, remainder: amount - Math.floor(amount * added / quantity) };
}
