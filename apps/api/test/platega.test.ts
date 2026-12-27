import { expect, it, vi } from 'vitest';
import { PlategaClient } from '../src/billing/platega.js';

const linkId = 'cafa517d-f4e1-4f4f-86df-0433c27172f4';
const orderId = '281b8492-da9c-481c-aec8-24e77d72ef65';
const paymentId = 'a4d3e6e9-38d9-4c0d-a784-122ee45c7f7a';

it('uses the v2 link endpoints and the v1 transaction status contract', async () => {
  const snapshot = {
    orderId, payload: orderId, usageMode: 1, paymentMode: 1, paymentMethod: 2,
    currency: 'RUB', minAmount: '1.00', maxAmount: '1.00', expiresAt: '2027-01-26T09:00:00Z',
  };
  const body = JSON.stringify(snapshot);
  const link = { ...snapshot, id: linkId, url: 'https://form.example.test/pay', active: true, revision: '2' };
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(link, { status: 201 }))
    .mockResolvedValueOnce(Response.json({ ...link, active: false, consumedTransactionId: paymentId }))
    .mockResolvedValueOnce(Response.json({ totalCount: 1, items: [{ id: paymentId, paymentLinkId: linkId }] }))
    .mockResolvedValueOnce(Response.json({
      id: paymentId, payload: orderId, status: 'PENDING', paymentMethod: 'SBPQR',
      paymentDetails: { amount: 1, currency: 'RUB' }, expiresIn: '00:12:34',
    }))
    .mockResolvedValueOnce(Response.json({ code: 'PaymentLink:LINK_STATE_CHANGED' }, { status: 409 }));
  const client = new PlategaClient({
    baseUrl: 'https://platega.example.test', merchantId: 'fixture-merchant', secret: 'fixture-key',
  }, fetcher);
  expect(await client.createLink(body, 'order-key')).toMatchObject({
    id: linkId, url: link.url, minAmount: 100, maxAmount: 100,
  });
  const [, options] = fetcher.mock.calls[0];
  const headers = new Headers(options?.headers);
  expect(headers.get('X-MerchantId')).toBe('fixture-merchant');
  expect(headers.get('X-Secret')).toBe('fixture-key');
  expect(headers.get('Idempotency-Key')).toBe('order-key');
  expect(options?.body).toBe(body);
  expect((await client.getLink(linkId)).consumedTransactionId).toBe(paymentId);
  expect(await client.transactions(linkId)).toEqual([{ id: paymentId, paymentLinkId: linkId }]);
  expect(await client.transaction(paymentId)).toMatchObject({
    amountKopecks: 100, currency: 'RUB', paymentMethod: 'SBPQR', remainingMs: 754_000,
  });
  await expect(client.deactivate(linkId, '2')).rejects.toMatchObject({ revisionConflict: true });
  expect(fetcher.mock.calls.map(([url, opts]) => [String(url).replace('https://platega.example.test', ''), opts?.method]))
    .toEqual([
      ['/v2/payment-links', 'POST'],
      [`/v2/payment-links/${linkId}`, 'GET'],
      [`/v2/payment-links/${linkId}/transactions?page=1&pageSize=20`, 'GET'],
      [`/transaction/${paymentId}`, 'GET'],
      [`/v2/payment-links/${linkId}/deactivate`, 'POST'],
    ]);
  expect(fetcher.mock.calls[4][1]?.body).toBe('{"expectedRevision":"2"}');
});
