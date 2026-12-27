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
