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
  const uuid = required(env, 'REMNAWAVE_MAIN_SQUAD_UUID').toLowerCase();
  if (!/^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(uuid)) {
    throw new Error('REMNAWAVE_MAIN_SQUAD_UUID must be a UUID.');
  }
  return uuid;
}

export function readRemnawaveConfig(env: NodeJS.ProcessEnv) {
  return {
    baseUrl: httpsOrigin(env, 'REMNAWAVE_BASE_URL'),
    token: required(env, 'REMNAWAVE_API_TOKEN'),
  };
}
