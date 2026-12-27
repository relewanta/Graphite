import { setTimeout as sleep } from 'node:timers/promises';
import { DatabaseService } from '../database.service.js';
import { readDatabaseUrl, readRemnawaveConfig } from '../env.js';
import { PanelTasks } from '../panel/panel-tasks.js';
import { RemnawaveClient } from '../panel/remnawave.js';
import { TrialWorker } from './trial-worker.js';
import { TrialsService } from './trials.service.js';

let databaseUrl: string;
let panel: ReturnType<typeof readRemnawaveConfig>;
try {
  databaseUrl = readDatabaseUrl(process.env);
  panel = readRemnawaveConfig(process.env);
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Invalid worker environment.');
  process.exit(1);
}

const database = new DatabaseService(databaseUrl);
const tasks = new PanelTasks(database);
const worker = new TrialWorker(
  database, tasks, new TrialsService(database, tasks), new RemnawaveClient(panel.baseUrl, panel.token),
);
const shutdown = new AbortController();
process.once('SIGINT', () => shutdown.abort());
process.once('SIGTERM', () => shutdown.abort());

try {
  while (!shutdown.signal.aborted) {
    try {
      if (await worker.processNext()) {
        continue;
      }
    } catch {
      console.error('Unable to process a trial task. The worker will retry.');
    }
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
