import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchStatus, MiniappError } from '../src/trial-api';

const subscriptionUrl = 'https://example.test/subscription';
const expiresAt = '2030-01-01T00:00:00Z';
const responses = {
  'main subscription': (url: string) => ({ status: 'issued', expiresAt, subscriptionUrl: url }),
  'payment link': (url: string) => ({
    access: { status: 'available', deviceLimit: 1 },
    billing: {
      priceKopecks: 100,
      order: {
        id: '00000000-0000-4000-8000-000000000001',
        kind: 'SUBSCRIPTION',
        state: 'WAITING',
        deadline: expiresAt,
        amountKopecks: 100,
        url,
        canCancel: true,
        transactionPending: false,
      },
    },
  }),
};

it('reads white quota metadata without storing an upstream URL', async () => {
  vi.stubGlobal('fetch', async () => Response.json({
    access: { status: 'available', deviceLimit: 1 }, billing: null,
    white: { status: 'issued', revision: 1, subscriptionUrl, package: null, canBuy: true },
  }));
  const status = await fetchStatus('test');
  expect(status.access).toEqual({ status: 'available', deviceLimit: 1 });
  expect(status.white).toEqual({ status: 'issued', revision: 1, packages: [], canBuy: true });
});

it('reads the catalog and keeps payment confirmation separate from delivery', async () => {
  const packages = [10, 50, 100].map((gigabytes) => ({ bytes: gigabytes * 1_073_741_824, priceKopecks: 100 }));
  const result = {
    id: '00000000-0000-4000-8000-000000000001', kind: 'TRAFFIC_PACKAGE', state: 'PAID',
    amountKopecks: 100, trafficBytes: packages[1].bytes, paymentConfirmed: true, fulfillment: 'pending', expired: false,
  };
  vi.stubGlobal('fetch', async () => Response.json({
    access: { status: 'available', deviceLimit: 1 },
    billing: { priceKopecks: 100, order: null, result },
    white: { status: 'updating', packages, canBuy: true },
  }));
  const status = await fetchStatus('test');
  expect(status.billing?.result).toEqual(result);
  expect(status.white?.packages).toEqual(packages);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

for (const [name, response] of Object.entries(responses)) {
  describe(name, () => {
    it('accepts HTTPS on a WebView without URL.parse', async () => {
      vi.spyOn(URL, 'parse').mockImplementation(() => {
        throw new TypeError('URL.parse is unavailable');
      });
      vi.stubGlobal('fetch', async () => Response.json(response(subscriptionUrl)));

      await expect(fetchStatus('test')).resolves.toBeDefined();
    });

    it.each([
      '/relative',
      'https://[',
      'http://example.test/subscription',
      'https://user@example.test/subscription',
      'https://:password@example.test/subscription',
    ])('rejects %s', async (url) => {
      vi.stubGlobal('fetch', async () => Response.json(response(url)));

      await expect(fetchStatus('test')).rejects.toBeInstanceOf(MiniappError);
    });
  });
}
