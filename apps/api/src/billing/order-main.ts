import { DatabaseService } from '../database.service.js';
import { readBillingConfig, readDatabaseUrl } from '../env.js';
import { PanelTasks } from '../panel/panel-tasks.js';
import { TrialsService } from '../subscriptions/trials.service.js';
import { BillingService } from './billing.service.js';
import { uuidPattern } from './platega.js';

const [id, action, ...extra] = process.argv.slice(2);
if (!id || !uuidPattern.test(id) || (action !== 'recheck' && action !== 'close') || extra.length) {
  console.error('Usage: pnpm --filter @graphite/api billing:order <order-id> <recheck|close>');
  process.exit(2);
}
let database: DatabaseService | undefined;
try {
  const config = readBillingConfig(process.env);
  if (!config) throw new Error('BILLING_ENABLED is false.');
  database = new DatabaseService(readDatabaseUrl(process.env));
  const billing = new BillingService(database, new TrialsService(database, new PanelTasks(database)), config);
  const result = await billing.operateAs(id.toLowerCase(), action, 'CLI');
  console.log(JSON.stringify({ orderId: id, action, ...result }));
  if (result.unavailable || (action === 'close' && result.state !== 'CLOSED')) process.exitCode = 1;
} catch {
  console.error(JSON.stringify({ orderId: id, action, result: 'ERROR' }));
  process.exitCode = 1;
} finally {
  await database?.onApplicationShutdown();
}
