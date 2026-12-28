import { createHmac, timingSafeEqual } from 'node:crypto';

const MAX_AGE_SECONDS = 3_600;
const MAX_CLOCK_SKEW_SECONDS = 30;

export function verifiedTelegramProfile(
  initData: string,
  botToken: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): { id: number; username: string | null; observedAt: Date } | undefined {
  const params = new URLSearchParams(initData);
  if (new Set(params.keys()).size !== params.size) {
    return;
  }

  const hash = params.get('hash');
  const authDate = params.get('auth_date');
  if (!hash || !/^[\da-f]{64}$/i.test(hash) || !authDate || !/^\d{1,12}$/.test(authDate)) {
    return;
  }
  const age = nowSeconds - Number(authDate);
  if (age > MAX_AGE_SECONDS || age < -MAX_CLOCK_SKEW_SECONDS) {
    return;
  }

  params.delete('hash');
  params.sort();
  const message = [...params.entries()].map(([key, value]) => `${key}=${value}`).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
  const expected = createHmac('sha256', secret).update(message).digest();
  if (!timingSafeEqual(expected, Buffer.from(hash, 'hex'))) {
    return;
  }

  try {
    const user: unknown = JSON.parse(params.get('user') ?? 'null');
    if (
      user && typeof user === 'object' && 'id' in user &&
      typeof user.id === 'number' && Number.isSafeInteger(user.id) && user.id > 0
    ) {
      return {
        id: user.id,
        username: 'username' in user && typeof user.username === 'string' && /^[a-z0-9_]{1,32}$/i.test(user.username)
          ? user.username : null,
        observedAt: new Date(Number(authDate) * 1_000),
      };
    }
  } catch {
    return;
  }
}
