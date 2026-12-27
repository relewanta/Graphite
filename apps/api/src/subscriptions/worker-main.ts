import { setTimeout as sleep } from 'node:timers/promises';
import { Api } from 'grammy';
import { BillingService } from '../billing/billing.service.js';
import { BillingWorker } from '../billing/billing-worker.js';
import { DatabaseService } from '../database.service.js';
import { readBillingConfig, readBotToken, readDatabaseUrl, readMiniappUrl, readRemnawaveConfig, readWhiteSquadUuid } from '../env.js';
import { SubscriptionReminders } from '../notifications/subscription-reminders.js';
import { WhiteAccess } from '../panel/white-access.js';
import { PanelTasks } from '../panel/panel-tasks.js';
import { RemnawaveClient } from '../panel/remnawave.js';
import { TrialWorker } from './trial-worker.js';
import { TrialsService } from './trials.service.js';

let databaseUrl: string;
let billingConfig: ReturnType<typeof readBillingConfig>;
let telegram: Api | undefined;
let whiteSquadUuid: string | null;
let miniappUrl: string | undefined;
let panel: ReturnType<typeof readRemnawaveConfig>;
try {
  databaseUrl = readDatabaseUrl(process.env);
  panel = readRemnawaveConfig(process.env);
  billingConfig = readBillingConfig(process.env);
  whiteSquadUuid = readWhiteSquadUuid(process.env);
  if (billingConfig || process.env.TELEGRAM_BOT_TOKEN?.trim()) {
    telegram = new Api(readBotToken(process.env), { timeoutSeconds: 8 });
    miniappUrl = readMiniappUrl(process.env);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Invalid worker environment.');
  process.exit(1);
}

const database = new DatabaseService(databaseUrl);
const tasks = new PanelTasks(database);
const subscriptions = new TrialsService(database, tasks);
const billingService = billingConfig ? new BillingService(database, subscriptions, billingConfig) : null;
const client = new RemnawaveClient(panel.baseUrl, panel.token);
const white = whiteSquadUuid ? new WhiteAccess(database, client, whiteSquadUuid) : null;
const reportWhiteFailure = billingService?.reportWhiteFailure.bind(billingService);
const reminders = telegram && miniappUrl ? new SubscriptionReminders(database, subscriptions, telegram, miniappUrl) : null;
const worker = new TrialWorker(
  database, tasks, subscriptions, client,
  billingService?.reportProvisioningFailure.bind(billingService),
);
const billing = billingService && telegram
  ? new BillingWorker(database, billingService, telegram)
  : null;
const shutdown = new AbortController();
process.once('SIGINT', () => shutdown.abort());
process.once('SIGTERM', () => shutdown.abort());

try {
  while (!shutdown.signal.aborted) {
    let processed = false;
    try {
      processed = await worker.processNext();
    } catch {
      console.error('Unable to process a panel task. The worker will retry.');
    }
    try {
      processed = await billing?.process() || processed;
    } catch {
      console.error('Unable to process a billing task. The worker will retry.');
    }
    try {
      processed = await white?.processNext(subscriptions, reportWhiteFailure) || processed;
    } catch {
      console.error('Unable to process white access. The worker will retry.');
    }
    try {
      processed = await reminders?.processNext() || processed;
    } catch {
      console.error('Unable to process a subscription reminder.');
    }
    if (processed) continue;
    try {
      await sleep(1_000, undefined, { signal: shutdown.signal });
    } catch (error) {
      if (!shutdown.signal.aborted) {
        throw error;
      }
    }
  }
} finally {
  await database.onApplicationShutdown();
}
