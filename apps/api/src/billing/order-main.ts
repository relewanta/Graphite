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
let auditStored = false;
try {
  const config = readBillingConfig(process.env);
  if (!config) throw new Error('BILLING_ENABLED is false.');
  database = new DatabaseService(readDatabaseUrl(process.env));
  const billing = new BillingService(database, new TrialsService(database, new PanelTasks(database)), config);
  const result = await billing.operate(id.toLowerCase(), action);
  await database.client.billingAudit.create({
    data: { orderId: id, action, result: result.unavailable ? `${result.state}:UNAVAILABLE` : result.state },
  });
  auditStored = true;
  console.log(JSON.stringify({ orderId: id, action, ...result }));
  if (result.unavailable || (action === 'close' && result.state !== 'CLOSED')) process.exitCode = 1;
} catch {
  if (database && !auditStored) {
    try {
      await database.client.billingAudit.create({ data: { orderId: id, action, result: 'ERROR' } });
    } catch {
      console.error(JSON.stringify({ orderId: id, action, result: 'AUDIT_WRITE_FAILED' }));
    }
  }
  console.error(JSON.stringify({ orderId: id, action, result: 'ERROR' }));
  process.exitCode = 1;
} finally {
  await database?.onApplicationShutdown();
}
