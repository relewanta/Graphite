import { expect, it } from 'vitest';
import { formatKopecks, parseKopecks } from '../src/billing/billing-values.js';

const modulePath = '../dist/subscriptions/trials.service.js';
const { paidExpiry }: typeof import('../src/subscriptions/trials.service.js') = await import(modulePath);

it('represents ruble amounts exactly in integer kopecks', () => {
  expect(formatKopecks(100)).toBe('1.00');
  expect(formatKopecks(109)).toBe('1.09');
  expect(parseKopecks(19.99)).toBe(1999);
  expect(parseKopecks('19.9')).toBe(1990);
  expect(parseKopecks(19.991)).toBeNull();
  expect(parseKopecks('1e2')).toBeNull();
});

it('adds 30 UTC days from the later of payment and existing access expiry', () => {
  const now = new Date('2026-03-08T11:00:00Z');
  expect(paidExpiry(now, null, 30).toISOString()).toBe('2026-04-07T11:00:00.000Z');
  expect(paidExpiry(now, new Date('2026-03-01T11:00:00Z'), 30).toISOString()).toBe('2026-04-07T11:00:00.000Z');
  expect(paidExpiry(now, new Date('2026-03-30T11:00:00Z'), 30).toISOString()).toBe('2026-04-29T11:00:00.000Z');
});

it('prorates the whole device purchase in UTC and applies the one-ruble minimum', async () => {
  const { devicePurchasePrice, renewalPrice } = await import('../src/billing/billing-values.js');
  const day = 86_400_000;
  expect(devicePurchasePrice(100, 1, 1)).toBe(100);
  expect(devicePurchasePrice(100, 3, 15 * day)).toBe(150);
  expect(devicePurchasePrice(100, 3, 15 * day + 1)).toBe(151);
  expect(devicePurchasePrice(4_900, 1, 15 * day + 1)).toBe(2_451);
  expect(renewalPrice(19_900, 4_900, 4)).toBe(24_800);
  expect(devicePurchasePrice(100, 2, 60 * day)).toBe(400);
  expect(devicePurchasePrice(101, 2, 15 * day + 1)).toBe(102);
  expect(renewalPrice(500, 100, 10)).toBe(1200);
});

it('converts only the unfulfilled portion of an addon using the resulting limit', async () => {
  const { deviceFulfillment, daysForPayment } = await import('../src/billing/billing-values.js');
  expect(deviceFulfillment(2, 9, 101, true)).toEqual({ added: 1, remainder: 51 });
  expect(deviceFulfillment(2, 10, 100, true)).toEqual({ added: 0, remainder: 100 });
  expect(deviceFulfillment(2, 3, 100, false)).toEqual({ added: 0, remainder: 100 });
  expect(daysForPayment(51, 1200)).toBe(2);
  expect(daysForPayment(0, 1200)).toBe(0);
  expect(daysForPayment(300, 100)).toBe(90);
});
it('uses the paid base price when a trial has one slot', async () => {
  const { renewalPrice } = await import('../src/billing/billing-values.js');
  expect(renewalPrice(19_900, 4_900, 1)).toBe(19_900);
  expect(renewalPrice(19_900, 4_900, 4)).toBe(24_800);
});
