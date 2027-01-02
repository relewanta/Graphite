import { BillingOperatorViews } from './billing/operator-views.js';
import { AdminController, AdminGuard, AdminLoginController } from './admin/admin.controller.js';
import { AdminAuth } from './admin/auth.js';
import type { AdminConfig } from './admin/auth.js';
import { Broadcasts } from './admin/broadcasts.js';
import { AdminOperations } from './admin/operations.js';
import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { BILLING, BillingService } from './billing/billing.service.js';
import type { BillingConfig } from './billing/billing.service.js';
import { PlategaController } from './billing/platega.controller.js';
import type { Platega } from './billing/platega.js';
import { DatabaseService } from './database.service.js';
import { HealthController } from './health.controller.js';
import { MiniappController } from './miniapp/miniapp.controller.js';
import { MiniappService } from './miniapp/miniapp.service.js';
import { MINIAPP_CONFIG } from './miniapp/miniapp-config.js';
import type { MiniappConfig } from './miniapp/miniapp-config.js';
import type { WhitePanel } from './panel/remnawave.js';
import { WhiteAccess } from './panel/white-access.js';
import { PanelTasks } from './panel/panel-tasks.js';
import { AccessOperations } from './subscriptions/access-operations.js';
import { TrialsService } from './subscriptions/trials.service.js';
import { PublicSubscription, PublicSubscriptionController, SUBSCRIPTION_PANEL } from './subscriptions/public-subscription.js';
import type { PanelSubscriptionClient } from './panel/subscription-client.js';
import { ReminderHistory } from './notifications/subscription-reminders.js';
import { UsersService } from './users/users.service.js';

@Module({
  controllers: [HealthController, MiniappController, PlategaController, AdminLoginController, AdminController, PublicSubscriptionController],
  providers: [MiniappService, ReminderHistory, PanelTasks, TrialsService, UsersService, AdminGuard, PublicSubscription],
})
class AppModule {}

export function createApp(
  databaseUrl: string,
  miniappConfig: MiniappConfig,
  billingConfig: BillingConfig | null = null,
  provider?: Platega,
  whitePanel?: { panel: WhitePanel; squadUuid: string },
  adminConfig: AdminConfig | null = null,
  subscriptionPanel: Pick<PanelSubscriptionClient, 'fetchProfile'> | null = null,
  accessPanel?: { panel: NonNullable<ConstructorParameters<typeof AccessOperations>[2]>; deviceKey: string },
) {
  return NestFactory.create(
    {
      module: AppModule,
      providers: [
        {
          provide: AdminAuth, inject: [DatabaseService],
          useFactory: (database: DatabaseService) => new AdminAuth(database, adminConfig),
        },
        {
          provide: Broadcasts, inject: [DatabaseService, UsersService],
          useFactory: (database: DatabaseService, users: UsersService) => new Broadcasts(database, users, adminConfig?.miniappUrl ?? '', String(adminConfig?.operatorId ?? '')),
        },
        {
          provide: AdminOperations, inject: [DatabaseService, UsersService, TrialsService, WhiteAccess, BILLING],
          useFactory: (database: DatabaseService, users: UsersService, trials: TrialsService, white: WhiteAccess, billing: BillingService | null) =>
            new AdminOperations(database, users, trials, white, billing, new BillingOperatorViews(database, trials, white), !!miniappConfig.whiteEnabled),
        },
        { provide: MINIAPP_CONFIG, useValue: miniappConfig },
        { provide: SUBSCRIPTION_PANEL, useValue: subscriptionPanel },
        {
          provide: AccessOperations, inject: [DatabaseService, WhiteAccess],
          useFactory: (database: DatabaseService, white: WhiteAccess) =>
            new AccessOperations(database, white, accessPanel?.panel ?? null, accessPanel?.deviceKey ?? ''),
        },
        {
          provide: WhiteAccess,
          inject: [DatabaseService],
          useFactory: (database: DatabaseService) => new WhiteAccess(database, whitePanel?.panel, whitePanel?.squadUuid),
        },
        {
          provide: BILLING,
          inject: [DatabaseService, TrialsService],
          useFactory: (database: DatabaseService, trials: TrialsService) => billingConfig
            ? new BillingService(database, trials, billingConfig, provider)
            : null,
        },
        {
          provide: DatabaseService,
          useFactory: () => new DatabaseService(databaseUrl),
        },
      ],
    },
    { abortOnError: false },
  );
}
