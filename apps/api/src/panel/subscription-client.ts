export type ClientHeaders = Record<string, string | string[] | undefined>;

const gatewayHeader = 'x-graphite-gate';
const excludedHeaders = new Set([
  'authorization', 'cookie', 'host', 'referer', 'origin', 'content-length', 'content-type', 'connection',
  'transfer-encoding', 'keep-alive', 'upgrade', 'te', 'trailer', 'forwarded', 'x-real-ip', 'via',
  'if-match', 'if-none-match', 'if-modified-since', 'if-unmodified-since', 'if-range', 'range',
]);
const metadataHeaders = [
  'subscription-userinfo', 'subscription-refill-date', 'profile-title', 'profile-update-interval',
  'support-url', 'announce', 'announce-url', 'routing', 'providerid', 'x-hwid-active',
  'x-hwid-not-supported', 'x-hwid-max-devices-reached', 'x-hwid-limit', 'retry-after',
];

type Profile = Record<string, unknown>;
type ProfileData = { kind: 'profiles'; format: 'xray-json'; profiles: Profile[] };
export type PanelProfile = { headers: Headers } & (
  | ProfileData
  | { kind: 'denied'; status: number; remarkBody?: string }
  | { kind: 'unsupported' | 'unavailable' }
);

export function renderSubscription(main: ProfileData, white?: ProfileData) {
  return {
    body: JSON.stringify([...main.profiles, ...(white?.profiles ?? [])]),
    contentType: 'application/json; charset=utf-8',
  };
}

const maximumProfileBytes = 2 * 1024 * 1024;
const maximumRemarkBytes = 16 * 1024;

function xrayProfile(value: unknown): value is Profile {
  return !!value && typeof value === 'object' && 'outbounds' in value && Array.isArray(value.outbounds) &&
    value.outbounds.length > 0 && value.outbounds.every((outbound: unknown) => !!outbound && typeof outbound === 'object' &&
      'protocol' in outbound && typeof outbound.protocol === 'string');
}

async function readBody(response: Response, maximumBytes: number): Promise<string | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let body = '';
  try {
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      bytes += part.value.byteLength;
      if (bytes > maximumBytes) return null;
      body += decoder.decode(part.value, { stream: true });
    }
    return body + decoder.decode();
  } catch {
    return null;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function containsOnlyRemnawaveRemarks(body: string, gate: string) {
  const value = body.trim();
  if (!value.startsWith('vless://') && !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return false;
  try {
    const links = value.startsWith('vless://') ? value : new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(value, 'base64'));
    // Panel remarks may also contain custom proxy links. Forward only its inert placeholders.
    return links.trim().split(/\r?\n/).every((link) => {
      if (!/^[\x21-\x7e]+$/.test(link)) return false;
      const url = URL.parse(link);
      if (!url || url.protocol !== 'vless:' || url.username !== '00000000-0000-0000-0000-000000000000' ||
          url.password || url.hostname !== '0.0.0.0' || url.port !== '1' || url.pathname || !url.hash ||
          url.searchParams.size !== 3 || url.searchParams.get('encryption') !== 'none' ||
          url.searchParams.get('type') !== 'tcp' || url.searchParams.get('security') !== 'none') return false;
      const remark = decodeURIComponent(url.hash);
      return !remark.includes('/api/sub/') && !remark.includes(gate);
    });
  } catch {
    return false;
  }
}

export class PanelSubscriptionClient {
  constructor(private readonly origin: string, private readonly gate: string, private readonly fetcher: typeof fetch = fetch) {}

  async fetchProfile(url: string, client: ClientHeaders): Promise<PanelProfile> {
    const target = URL.parse(url);
    const headers = new Headers();
    if (!target || target.origin !== this.origin || target.username || target.password || target.search || target.hash ||
        !/^\/api\/sub\/[\w-]{1,128}$/.test(target.pathname)) return { kind: 'unavailable', headers };

    const requestHeaders = new Headers();
    const connection = client.connection ?? '';
    const connectionHeaders = new Set(String(connection).toLowerCase().split(',').map((field) => field.trim()));
    for (const [field, value] of Object.entries(client)) {
      if (value === undefined || excludedHeaders.has(field) || connectionHeaders.has(field) ||
          field.startsWith('proxy-') || field.startsWith('x-forwarded-') || field.startsWith('x-graphite-')) continue;
      requestHeaders.set(field, Array.isArray(value) ? value.join(', ') : value);
    }
    requestHeaders.set(gatewayHeader, this.gate);
    let response: Response;
    try {
      response = await this.fetcher(target, { headers: requestHeaders, redirect: 'manual', signal: AbortSignal.timeout(4_000) });
    } catch {
      return { kind: 'unavailable', headers };
    }
    for (const field of metadataHeaders) {
      const value = response.headers.get(field);
      if (value !== null && !value.includes(this.gate) && !value.includes(url) &&
          (!value.includes(this.origin) || !value.includes('/api/sub/'))) headers.set(field, value);
    }
    const hwidDenied = ['x-hwid-not-supported', 'x-hwid-max-devices-reached', 'x-hwid-limit']
      .some((field) => headers.get(field) === 'true');
    const contentType = response.headers.get('content-type');
    const mediaType = contentType?.split(';')[0].trim().toLowerCase();
    if (hwidDenied || [400, 401, 403, 404, 410].includes(response.status)) {
      if (hwidDenied && response.status === 200 && contentType && mediaType === 'text/plain') {
        const remarkBody = await readBody(response, maximumRemarkBytes);
        if (remarkBody && containsOnlyRemnawaveRemarks(remarkBody, this.gate)) {
          headers.set('content-type', contentType);
          return { kind: 'denied', status: response.status, headers, remarkBody };
        }
      } else {
        await response.body?.cancel().catch(() => undefined);
      }
      return { kind: 'denied', status: response.status, headers };
    }
    if (!response.ok || response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      return { kind: 'unavailable', headers };
    }
    if (mediaType !== 'application/json') {
      await response.body?.cancel().catch(() => undefined);
      return { kind: 'unsupported', headers };
    }
    const body = await readBody(response, maximumProfileBytes);
    let profiles: unknown;
    try {
      profiles = body === null ? null : JSON.parse(body);
    } catch {
      return { kind: 'unsupported', headers };
    }
    if (!Array.isArray(profiles) || !profiles.length || !profiles.every(xrayProfile) ||
        JSON.stringify(profiles).includes(`${this.origin}/api/sub/`)) return { kind: 'unsupported', headers };
    return { kind: 'profiles', format: 'xray-json', profiles, headers };
  }
}
