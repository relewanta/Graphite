import { describe, expect, it } from 'vitest';
import { accessGrantExpiry, gigabytesToBytes } from '../src/subscriptions/trials.service.js';

describe('manual grants', () => {
  const now = new Date('2026-12-28T23:59:59.000Z');

  it('adds whole UTC days to the latest confirmed or pending term', () => {
    expect(accessGrantExpiry(now, new Date('2026-12-30T00:00:00Z'), null, new Date('2026-12-31T12:00:00Z'), 2).toISOString())
      .toBe('2027-01-02T12:00:00.000Z');
    expect(accessGrantExpiry(now, new Date('2026-12-27T00:00:00Z'), null, null, 1).toISOString())
      .toBe('2026-12-29T23:59:59.000Z');
  });

  it('uses binary gigabytes without rounding', () => {
    expect(gigabytesToBytes(3)).toBe(3_221_225_472n);
  });
});
