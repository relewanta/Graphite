import { setTimeout as sleep } from 'node:timers/promises';
import { Api } from 'grammy';
import { BillingService } from '../billing/billing.service.js';
import { BillingWorker } from '../billing/billing-worker.js';
import { DatabaseService } from '../database.service.js';
import { readBillingConfig, readBotToken, readDatabaseUrl, readRemnawaveConfig } from '../env.js';
import { PanelTasks } from '../panel/panel-tasks.js';
import { RemnawaveClient } from '../panel/remnawave.js';
import { TrialWorker } from './trial-worker.js';
import { TrialsService } from './trials.service.js';

let databaseUrl: string;
let billingConfig: ReturnType<typeof readBillingConfig>;
let telegram: Api | undefined;
let panel: ReturnType<typeof readRemnawaveConfig>;
try {
  databaseUrl = readDatabaseUrl(process.env);
  panel = readRemnawaveConfig(process.env);
  billingConfig = readBillingConfig(process.env);
  if (billingConfig) telegram = new Api(readBotToken(process.env), { timeoutSeconds: 8 });
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Invalid worker environment.');
  process.exit(1);
}

const database = new DatabaseService(databaseUrl);
const tasks = new PanelTasks(database);
const subscriptions = new TrialsService(database, tasks);
const billingService = billingConfig ? new BillingService(database, subscriptions, billingConfig) : null;
const worker = new TrialWorker(
  database, tasks, subscriptions, new RemnawaveClient(panel.baseUrl, panel.token),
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
