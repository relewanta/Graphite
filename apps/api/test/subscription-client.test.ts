import { expect, it, vi } from 'vitest';
import { PanelSubscriptionClient } from '../src/panel/subscription-client.js';

const origin = 'https://panel.example.test';
const url = `${origin}/api/sub/fixture`;
const gate = 'fixture-gate';
const profile = { remarks: 'Main', outbounds: [{ protocol: 'vless', settings: {} }] };

it('lets the panel choose the format and HWID policy from the client headers', async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json([profile], {
    headers: { 'profile-title': 'Configured by panel', 'profile-web-page-url': url, 'x-hwid-active': 'true' },
  }));
  const client = new PanelSubscriptionClient(origin, gate, fetcher);
  const result = await client.fetchProfile(url, {
    'user-agent': 'Happ/4.8.17', 'x-hwid': 'fixture-hwid', 'x-device-os': 'Windows',
    'x-custom-rule': 'panel decides', 'x-graphite-gate': 'untrusted', authorization: 'inbound',
    'x-forwarded-for': 'untrusted address', referer: 'https://subs.example.test/private',
  });
  const [target, init] = fetcher.mock.calls[0];
  const sent = new Headers(init?.headers);
  expect(String(target)).toBe(url);
  expect(init?.redirect).toBe('manual');
  expect(sent.get('user-agent')).toBe('Happ/4.8.17');
  expect(sent.get('x-hwid')).toBe('fixture-hwid');
  expect(sent.get('x-device-os')).toBe('Windows');
  expect(sent.get('x-custom-rule')).toBe('panel decides');
  expect(sent.get('x-graphite-gate')).toBe(gate);
  expect(sent.has('authorization')).toBe(false);
  expect(sent.has('x-forwarded-for')).toBe(false);
  expect(sent.has('referer')).toBe(false);
  expect(result).toMatchObject({ kind: 'profiles', profiles: [profile] });
  expect(result.headers.get('profile-title')).toBe('Configured by panel');
  expect(result.headers.has('profile-web-page-url')).toBe(false);
});

it.each(['x-hwid-max-devices-reached', 'x-hwid-not-supported', 'x-hwid-limit'])(
  'returns no configuration when the panel sets %s on a successful HTTP response',
  async (flag) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json([profile], { headers: { [flag]: 'true' } }));
    const result = await new PanelSubscriptionClient(origin, gate, fetcher).fetchProfile(url, {});
    expect(result).toEqual({ kind: 'denied', status: 200, headers: new Headers({ [flag]: 'true' }) });
  },
);

const remark = 'vless://00000000-0000-0000-0000-000000000000@0.0.0.0:1?encryption=none&type=tcp&security=none#' +
  encodeURIComponent('Превышен лимит устройств');

it.each([remark, Buffer.from(remark).toString('base64')])('keeps the original inert HWID remark', async (body) => {
  const headers = { 'x-hwid-max-devices-reached': 'true', 'content-type': 'text/plain; charset=utf-8' };
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(body, { headers }));
  const result = await new PanelSubscriptionClient(origin, gate, fetcher).fetchProfile(url, {});
  expect(result).toEqual({ kind: 'denied', status: 200, headers: new Headers(headers), remarkBody: body });
});

it.each([
  remark.replace('0.0.0.0', 'vpn.example.test'),
  remark.replace('00000000-0000-0000-0000-000000000000', '00000000-0000-4000-8000-000000000001'),
  `${remark}\n${remark.replace('0.0.0.0', 'vpn.example.test')}`,
  `${remark}\r${remark.replace('0.0.0.0', 'vpn.example.test')}`,
])('does not forward a denial body with a non-placeholder link', async (body) => {
  const headers = { 'x-hwid-max-devices-reached': 'true' };
  const encoded = Buffer.from(body).toString('base64');
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(encoded, { headers }));
  const result = await new PanelSubscriptionClient(origin, gate, fetcher).fetchProfile(url, {});
  expect(result).toEqual({ kind: 'denied', status: 200, headers: new Headers(headers) });
});

it('honors a panel response that allows a profile without HWID', async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json([profile]));
  expect(await new PanelSubscriptionClient(origin, gate, fetcher).fetchProfile(url, {})).toMatchObject({
    kind: 'profiles', profiles: [profile],
  });
});

it.each([
  ['Mihomo', () => new Response('proxies: []', { headers: { 'content-type': 'application/yaml' } })],
  ['browser HTML', () => new Response('<html></html>', { headers: { 'content-type': 'text/html' } })],
  ['invalid JSON', () => new Response('{', { headers: { 'content-type': 'application/json' } })],
  ['JSON without outbounds', () => Response.json([{ outbounds: [] }])],
])('rejects %s without returning profile data', async (_label, reply) => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(reply());
  expect(await new PanelSubscriptionClient(origin, gate, fetcher).fetchProfile(url, {})).toMatchObject({ kind: 'unsupported' });
});

it('does not send credentials to a different host or follow an upstream redirect', async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.redirect('https://other.example.test/'));
  const client = new PanelSubscriptionClient(origin, gate, fetcher);
  expect(await client.fetchProfile('https://other.example.test/api/sub/fixture', {})).toMatchObject({ kind: 'unavailable' });
  expect(fetcher).not.toHaveBeenCalled();
  expect(await client.fetchProfile(url, {})).toMatchObject({ kind: 'unavailable' });
  expect(fetcher).toHaveBeenCalledTimes(1);
});
