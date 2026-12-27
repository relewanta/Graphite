import { createApp } from './app.module.js';
import { readBillingConfig, readBotToken, readDatabaseUrl, readMainSquadUuid } from './env.js';
import type { MiniappConfig } from './miniapp/miniapp-config.js';

let databaseUrl: string;
let billingConfig: ReturnType<typeof readBillingConfig>;
let miniappConfig: MiniappConfig;
try {
  billingConfig = readBillingConfig(process.env);
  databaseUrl = readDatabaseUrl(process.env);
  miniappConfig = { botToken: readBotToken(process.env), mainSquadUuid: readMainSquadUuid(process.env) };
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Invalid API environment.');
  process.exit(1);
}

try {
  const app = await createApp(databaseUrl, miniappConfig, billingConfig);
  app.enableShutdownHooks();
  await app.listen(3000, '0.0.0.0');
} catch {
  console.error('Unable to start the API.');
  process.exit(1);
}
