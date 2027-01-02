import { readAdminConfig } from './admin/auth.js';
import { readBillingConfig, readBotToken, readDatabaseUrl, readMainSquadUuid, readRemnawaveConfig, readSubscriptionConfig, readWhiteSquadUuid } from './env.js';
import type { MiniappConfig } from './miniapp/miniapp-config.js';

let databaseUrl: string;
let adminConfig: ReturnType<typeof readAdminConfig>;
let billingConfig: ReturnType<typeof readBillingConfig>;
let miniappConfig: MiniappConfig;
let panel: ReturnType<typeof readRemnawaveConfig>;
let subscription: ReturnType<typeof readSubscriptionConfig>;
let squadUuid: string | null;
try {
  billingConfig = readBillingConfig(process.env);
  adminConfig = readAdminConfig(process.env);
  databaseUrl = readDatabaseUrl(process.env);
  squadUuid = readWhiteSquadUuid(process.env);
  panel = readRemnawaveConfig(process.env);
  subscription = readSubscriptionConfig(process.env);
  miniappConfig = {
    botToken: readBotToken(process.env), mainSquadUuid: readMainSquadUuid(process.env),
    whiteEnabled: !!squadUuid, subscriptionOrigin: subscription.origin,
  };
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Invalid API environment.');
  process.exit(1);
}

try {
  const { createApp } = await import('./app.module.js');
  const remnawave = new (await import('./panel/remnawave.js')).RemnawaveClient(panel.baseUrl, panel.token);
  const whitePanel = squadUuid ? { panel: remnawave, squadUuid } : undefined;
  const subscriptionPanel = new (await import('./panel/subscription-client.js')).PanelSubscriptionClient(panel.baseUrl, subscription.gate);
  const app = await createApp(databaseUrl, miniappConfig, billingConfig, undefined, whitePanel, adminConfig, subscriptionPanel, { panel: remnawave, deviceKey: subscription.gate });
  app.enableShutdownHooks();
  await app.listen(3000, '0.0.0.0');
} catch {
  console.error('Unable to start the API.');
  process.exit(1);
}
