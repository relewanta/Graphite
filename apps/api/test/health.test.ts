import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { readDatabaseUrl } from '../src/env.js';

const builtAppPath = '../dist/app.module.js';
const { createApp }: typeof import('../src/app.module.js') = await import(builtAppPath);

describe('GET /health', () => {
  it.each([
    { database: 'available', url: () => readDatabaseUrl(process.env), status: 200, body: 'ok' },
    {
      database: 'unavailable',
      url: () => 'postgresql://graphite@127.0.0.1:1/graphite',
      status: 503,
      body: 'unavailable',
    },
  ])('returns $status when PostgreSQL is $database', async ({ url, status, body }) => {
    const app = await createApp(url(), {
      botToken: 'test-bot-token',
      subscriptionOrigin: 'https://subs.example.test',
      mainSquadUuid: '56e53ade-2182-46cf-a3af-5b1887d7e276',
    });
    try {
      await app.listen(0, '127.0.0.1');
      const response = await fetch(`${await app.getUrl()}/health`);
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ status: body });
    } finally {
      await app.close();
    }
  });
});

describe('API startup', () => {
  it.each([
    { label: 'a missing', url: undefined, message: 'DATABASE_URL is required.' },
    { label: 'an empty', url: '', message: 'DATABASE_URL is required.' },
    {
      label: 'an invalid',
      url: 'https://db/graphite',
      message: 'DATABASE_URL must be a PostgreSQL URL',
    },
  ])('reports $label DATABASE_URL', ({ url, message }) => {
    const env = { ...process.env };
    if (url === undefined) {
      delete env.DATABASE_URL;
    } else {
      env.DATABASE_URL = url;
    }

    const entrypoint = fileURLToPath(new URL('../dist/main.js', import.meta.url));
    const result = spawnSync(process.execPath, [entrypoint], {
      env,
      encoding: 'utf8',
      timeout: 5_000,
    });

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    if (url) {
      expect(result.stderr).not.toContain(url);
    }
  });
});
