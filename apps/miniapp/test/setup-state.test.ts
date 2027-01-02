import { expect, it, vi } from 'vitest';
import { detectPlatform, happImportLink } from '../src/setup-state';

it('detects mobile and desktop Telegram platforms and leaves unknown devices for manual selection', () => {
  expect(detectPlatform('android', '', 0)).toBe('android');
  expect(detectPlatform('ios', '', 0)).toBe('ios');
  expect(detectPlatform('macos', '', 0)).toBe('macos');
  expect(detectPlatform('tdesktop', 'Windows NT', 0)).toBe('windows');
  expect(detectPlatform('weba', 'Macintosh', 5)).toBe('ios');
  expect(detectPlatform('tdesktop', 'X11; Linux x86_64', 0)).toBeNull();
});

it('imports only a Graphite HTTPS subscription link and rejects extra URL components', () => {
  const url = `https://subs.example.test/api/vpn/sub/${'x'.repeat(43)}`;
  expect(happImportLink(url)).toBe(`happ://add/${url}`);
  expect(happImportLink(`${url}?client=happ`)).toBeNull();
  expect(happImportLink(`${url}#payload`)).toBeNull();
  expect(happImportLink(url.replace('https://', 'http://'))).toBeNull();
  expect(happImportLink(url.replace('https://', 'https://user:pass@'))).toBeNull();
  expect(happImportLink(url.replace('/vpn/sub/', '/elsewhere/'))).toBeNull();
});

it('opens the browser handoff from the fragment without requesting the subscription', async () => {
  const subscription = `https://subs.example.test/api/vpn/sub/${'x'.repeat(43)}`;
  const link = { href: '', hidden: true };
  const replaceState = vi.fn();
  const fetch = vi.fn();
  vi.stubGlobal('window', {
    location: { hash: '#' + encodeURIComponent(subscription), pathname: '/open-happ.html' },
    history: { replaceState },
  });
  vi.stubGlobal('document', { querySelector: () => link, getElementById: () => null });
  vi.stubGlobal('fetch', fetch);

  try {
    await import('../src/open-happ');
    expect(replaceState).toHaveBeenCalledWith(null, '', '/open-happ.html');
    expect(link).toEqual({ href: `happ://add/${subscription}`, hidden: false });
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});
