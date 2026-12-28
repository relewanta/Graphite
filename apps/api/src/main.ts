import { readAdminConfig } from './admin/auth.js';
import { readBillingConfig, readBotToken, readDatabaseUrl, readMainSquadUuid, readRemnawaveConfig, readWhiteSquadUuid } from './env.js';
import type { MiniappConfig } from './miniapp/miniapp-config.js';

let databaseUrl: string;
let adminConfig: ReturnType<typeof readAdminConfig>;
let billingConfig: ReturnType<typeof readBillingConfig>;
let miniappConfig: MiniappConfig;
let white: (ReturnType<typeof readRemnawaveConfig> & { squadUuid: string }) | undefined;
try {
  billingConfig = readBillingConfig(process.env);
  adminConfig = readAdminConfig(process.env);
  databaseUrl = readDatabaseUrl(process.env);
  const squadUuid = readWhiteSquadUuid(process.env);
  if (squadUuid) white = { ...readRemnawaveConfig(process.env), squadUuid };
  miniappConfig = {
    botToken: readBotToken(process.env), mainSquadUuid: readMainSquadUuid(process.env), whiteEnabled: !!white,
  };
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Invalid API environment.');
  process.exit(1);
}

try {
  const { createApp } = await import('./app.module.js');
  const whitePanel = white && {
    panel: new (await import('./panel/remnawave.js')).RemnawaveClient(white.baseUrl, white.token),
    squadUuid: white.squadUuid,
  };
  const app = await createApp(databaseUrl, miniappConfig, billingConfig, undefined, whitePanel, adminConfig);
  app.enableShutdownHooks();
  await app.listen(3000, '0.0.0.0');
} catch {
  console.error('Unable to start the API.');
  process.exit(1);
}
