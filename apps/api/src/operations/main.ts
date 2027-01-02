import { AccessOperations } from '../subscriptions/access-operations.js';
import { stat } from 'node:fs/promises';
import { Api, GrammyError, InputFile } from 'grammy';
import { AdminTelegramWorker } from '../admin/telegram-worker.js';
import { billingQueueStalled } from '../billing/billing-worker.js';
import { DatabaseService } from '../database.service.js';
import { readBotToken, readDatabaseUrl, readOperatorTelegramId, readRemnawaveConfig } from '../env.js';
import { SubscriptionReminders } from '../notifications/subscription-reminders.js';
import { PanelTasks } from '../panel/panel-tasks.js';
import { RemnawaveClient } from '../panel/remnawave.js';
import { WhiteAccess } from '../panel/white-access.js';
import { TrialsService } from '../subscriptions/trials.service.js';
import { UsersService } from '../users/users.service.js';
import { backupProblem, deliverPending, observe, observePanel, readOptional, readState, saveState } from './incidents.js';

const directory = '/stage7';
const minute = 60_000;
const maxArchiveBytes = 45 * 1_024 * 1_024;

async function monitor(heartbeat: string, adminHeartbeat: string) {
  const now = Date.now();
  const statePath = `${directory}/incidents.json`;
  const [state, started, receipt, attempt] = await Promise.all([
    readState(statePath), readOptional(`${directory}/started`),
    readOptional(`${directory}/backup.receipt`), readOptional(`${directory}/backup.attempt`),
  ]);
  const startedAt = Number(started) * 1_000;
  if (!startedAt) throw new Error('Missing start time.');
  const owner = String(readOperatorTelegramId(process.env));
  const telegram = new Api(readBotToken(process.env), { timeoutSeconds: 8 });
  const persist = () => saveState(statePath, state);
  observe(state, 'backup', 'Бэкап Graphite', backupProblem(now, startedAt, receipt, attempt), now);
  const workerStalled = (stamp: string) => now - (Number(stamp) * 1_000 || startedAt) >= 5 * minute;
  observe(state, 'worker', 'Воркер Graphite', workerStalled(heartbeat) ? 'Нет отметки о завершённом проходе 5 минут.' : false, now);
  const adminEnabled = process.env.STAGE7_ADMIN_ENABLED === 'true';
  if (adminEnabled) {
    observe(state, 'admin-worker', 'Воркер Telegram', workerStalled(adminHeartbeat) ? 'Нет отметки о завершённом проходе 5 минут.' : false, now);
  }
  // Keep the host-side checks independent of PostgreSQL and Remnawave.
  await persist();
  await deliverPending(state, telegram, owner, now, persist);

  const panel = readRemnawaveConfig(process.env);
  const database = new DatabaseService(readDatabaseUrl(process.env));
  const tasks = new PanelTasks(database);
  const overdue = new Date(now - 10 * minute);
  const checks: Record<string, Promise<boolean>> = {
    'основного доступа': tasks.stalled(overdue),
    'отвязки и перевыпуска': new AccessOperations(database, new WhiteAccess(database), null, '').stalled(overdue),
    напоминаний: new SubscriptionReminders(database, new TrialsService(database, tasks), telegram, '').stalled(overdue),
  };
  if (process.env.STAGE7_WHITE_ENABLED === 'true') checks['белого доступа'] = new WhiteAccess(database).stalled(overdue);
  if (process.env.BILLING_ENABLED === 'true') checks.биллинга = billingQueueStalled(database, overdue);
  if (adminEnabled) {
    checks.рассылок = new AdminTelegramWorker(database, new UsersService(database), telegram, owner).stalled(overdue, new Date(now));
  }
  try {
    await Promise.all([
      ...Object.entries(checks).map(async ([name, check]) => {
        try {
          const stalled = await check;
          observe(state, `queue:${name}`, `Очередь ${name}`, stalled ? 'Есть просроченные задачи или исчерпан порог повторов.' : false, now);
        } catch {
          console.warn(`Unable to check queue (${name}).`);
        }
      }),
      new RemnawaveClient(panel.baseUrl, panel.token).availability().then((result) => observePanel(state, result, now)),
    ]);
    await persist();
    await deliverPending(state, telegram, owner, now, persist);
  } finally {
    await database.onApplicationShutdown();
  }
}

async function upload(file: string, name: string) {
  if (!/^graphite-[0-9]{8}T[0-9]{6}Z\.dump\.age$/.test(name) || file !== `${directory}/${name}`) {
    throw new Error('Invalid archive path.');
  }
  const archive = await stat(file);
  if (!archive.isFile() || archive.size > maxArchiveBytes || archive.size <= 0) throw new Error('Invalid archive size.');
  const telegram = new Api(readBotToken(process.env), { timeoutSeconds: 90 });
  const owner = readOperatorTelegramId(process.env);
  try {
    const chat = await telegram.getChat(owner);
    if (chat.type !== 'private' || chat.id !== owner) throw new Error('Invalid backup recipient.');
    const message = await telegram.sendDocument(owner, new InputFile(file, name), {
      caption: `Резервная копия Graphite · ${name}`,
    });
    console.log(message.message_id);
  } catch (error) {
    if (error instanceof GrammyError && error.error_code < 500 && error.error_code !== 429) {
      console.log('permanent');
    } else {
      const retryAfter = error instanceof GrammyError ? error.parameters.retry_after ?? 0 : 0;
      console.log(`retry ${retryAfter}`);
    }
    process.exitCode = 1;
  }
}

try {
  const [action, first = '', second = ''] = process.argv.slice(2);
  if (action === 'check-backup-target') {
    const url = new URL(readDatabaseUrl(process.env));
    if (url.hostname !== 'db' || (url.port && url.port !== '5432') || url.pathname !== '/graphite' ||
        [...url.searchParams.keys()].some((key) => key !== 'schema')) {
      throw new Error('Backups require the Compose db/graphite database.');
    }
  } else if (action === 'monitor') {
    await monitor(first, second);
  } else if (action === 'upload') {
    await upload(first, second);
  } else {
    throw new Error('Unknown operations command.');
  }
} catch {
  console.error('Graphite operations command failed.');
  process.exitCode = 1;
}
