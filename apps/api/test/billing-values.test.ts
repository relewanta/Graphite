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
