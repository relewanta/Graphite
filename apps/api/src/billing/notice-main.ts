import { setTimeout as sleep } from 'node:timers/promises';
import { Api } from 'grammy';
import { DatabaseService } from '../database.service.js';
import { readBillingConfig, readBotToken, readDatabaseUrl } from '../env.js';
import { PanelTasks } from '../panel/panel-tasks.js';
import { TrialsService } from '../subscriptions/trials.service.js';
import { BillingService } from './billing.service.js';
import { BillingNoticeSender } from './billing-worker.js';

const shutdown = new AbortController();
process.once('SIGINT', () => shutdown.abort());
process.once('SIGTERM', () => shutdown.abort());

function wait(ms: number) {
  return sleep(ms, undefined, { signal: shutdown.signal }).catch((error: unknown) => {
    if (!shutdown.signal.aborted) throw error;
  });
}

try {
  const config = readBillingConfig(process.env);
  if (!config) {
    while (!shutdown.signal.aborted) await wait(86_400_000);
  } else {
    const telegram = new Api(readBotToken(process.env), { timeoutSeconds: 8 });
    const database = new DatabaseService(readDatabaseUrl(process.env));
    const billing = new BillingService(database, new TrialsService(database, new PanelTasks(database)), config);
    const notices = new BillingNoticeSender(database, telegram);
    const check = (async () => {
      while (!shutdown.signal.aborted) {
        try {
          await billing.reportOverdueAccess(new Date());
        } catch {
          console.error('Unable to check overdue paid access.');
        }
        await wait(60_000);
      }
    })();
    try {
      while (!shutdown.signal.aborted) {
        let sent = false;
        try {
          sent = await notices.process();
        } catch {
          console.error('Unable to dispatch billing notifications.');
        }
        await wait(sent ? 50 : 1_000);
      }
    } finally {
      shutdown.abort();
      await check;
      await database.onApplicationShutdown();
    }
  }
} catch {
  console.error('Unable to start or stop the billing notification sender.');
  process.exitCode = 1;
}
