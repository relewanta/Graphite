export function readDatabaseUrl(env: NodeJS.ProcessEnv): string {
  const value = env.DATABASE_URL?.trim();
  if (!value) {
    throw new Error('DATABASE_URL is required. Set it to a PostgreSQL connection URL.');
  }

  const url = URL.parse(value);
  if (
    !url ||
    (url.protocol !== 'postgresql:' && url.protocol !== 'postgres:') ||
    !url.hostname ||
    !url.pathname.slice(1) ||
    url.port === '0'
  ) {
    throw new Error('DATABASE_URL must be a PostgreSQL URL with a host and database name.');
  }

  return value;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) {
    throw new Error(`${name} is required.`);
  }
  return value;
}

function httpsOrigin(env: NodeJS.ProcessEnv, name: string): string {
  const url = URL.parse(required(env, name));
  if (
    !url || url.protocol !== 'https:' || !url.hostname || url.username || url.password ||
    url.pathname !== '/' || url.search || url.hash
  ) {
    throw new Error(`${name} must be an HTTPS origin without a path or credentials.`);
  }
  return url.origin;
}

export function readBotToken(env: NodeJS.ProcessEnv): string {
  return required(env, 'TELEGRAM_BOT_TOKEN');
}

export function readMiniappUrl(env: NodeJS.ProcessEnv): string {
  return httpsOrigin(env, 'MINIAPP_URL');
}

export function readMainSquadUuid(env: NodeJS.ProcessEnv): string {
  return squadUuid(env, 'REMNAWAVE_MAIN_SQUAD_UUID');
}

function squadUuid(env: NodeJS.ProcessEnv, name: string) {
  const uuid = required(env, name).toLowerCase();
  if (!/^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(uuid)) {
    throw new Error(`${name} must be a UUID.`);
  }
  return uuid;
}

export function readWhiteSquadUuid(env: NodeJS.ProcessEnv) {
  if (!env.REMNAWAVE_WHITE_SQUAD_UUID?.trim()) return null;
  const uuid = squadUuid(env, 'REMNAWAVE_WHITE_SQUAD_UUID');
  if (uuid === readMainSquadUuid(env)) {
    throw new Error('REMNAWAVE_WHITE_SQUAD_UUID must differ from REMNAWAVE_MAIN_SQUAD_UUID.');
  }
  return uuid;
}

export function readRemnawaveConfig(env: NodeJS.ProcessEnv) {
  return {
    baseUrl: httpsOrigin(env, 'REMNAWAVE_BASE_URL'),
    token: required(env, 'REMNAWAVE_API_TOKEN'),
  };
}

export function readSubscriptionConfig(env: NodeJS.ProcessEnv) {
  const origin = httpsOrigin(env, 'SUBSCRIPTION_URL');
  if ([readMiniappUrl(env), env.ADMIN_URL?.trim(), env.REMNAWAVE_BASE_URL?.trim()]
    .some((value) => value && URL.parse(value)?.hostname === new URL(origin).hostname)) {
    throw new Error('SUBSCRIPTION_URL must use a separate hostname.');
  }
  const gate = required(env, 'REMNAWAVE_SUBSCRIPTION_GATE');
  if (!/^[\da-f]{64}$/.test(gate)) throw new Error('REMNAWAVE_SUBSCRIPTION_GATE must be 64 lowercase hexadecimal characters.');
  return { origin, gate, operatorId: readOperatorTelegramId(env) };
}

function positiveInteger(env: NodeJS.ProcessEnv, name: string, maximum = Number.MAX_SAFE_INTEGER): number {
  const value = required(env, name);
  const number = Number(value);
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(number) || number > maximum) {
    throw new Error(`${name} must be a positive integer no greater than ${maximum}.`);
  }
  return number;
}

export function readOperatorTelegramId(env: NodeJS.ProcessEnv) {
  return positiveInteger(env, 'BILLING_ADMIN_TELEGRAM_ID');
}

export function readBillingConfig(env: NodeJS.ProcessEnv) {
  const enabled = env.BILLING_ENABLED || 'false';
  if (enabled === 'false') return null;
  if (enabled !== 'true') throw new Error('BILLING_ENABLED must be true or false.');
  const whiteSquadUuid = readWhiteSquadUuid(env);
  const priceKopecks = positiveInteger(env, 'PLAN_PRICE_KOPECKS', 2_147_483_647);
  const devicePriceKopecks = positiveInteger(env, 'DEVICE_PRICE_KOPECKS', 306_783_378);
  if (priceKopecks + 7 * devicePriceKopecks > 2_147_483_647) {
    throw new Error('PLAN_PRICE_KOPECKS and DEVICE_PRICE_KOPECKS exceed the maximum renewal amount.');
  }
  return {
    ...(whiteSquadUuid ? { whitePackage: {
      bytes: positiveInteger(env, 'WHITE_TRAFFIC_PACKAGE_BYTES', Number.MAX_SAFE_INTEGER - 1_073_741_824),
      priceKopecks: positiveInteger(env, 'WHITE_TRAFFIC_PACKAGE_PRICE_KOPECKS', 2_147_483_647),
    } } : {}),
    baseUrl: env.PLATEGA_BASE_URL ? httpsOrigin(env, 'PLATEGA_BASE_URL') : 'https://api.payplatform.cc',
    merchantId: required(env, 'PLATEGA_MERCHANT_ID'),
    secret: required(env, 'PLATEGA_SECRET'),
    priceKopecks, devicePriceKopecks,
    adminTelegramId: readOperatorTelegramId(env),
    retryWindowMs: env.PLATEGA_IDEMPOTENCY_WINDOW_SECONDS
      ? 1_000 * positiveInteger(env, 'PLATEGA_IDEMPOTENCY_WINDOW_SECONDS', 86_400 * 365)
      : 0,
    miniappUrl: readMiniappUrl(env),
    mainSquadUuid: readMainSquadUuid(env),
  };
}
