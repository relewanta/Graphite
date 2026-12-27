import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DatabaseService } from './database.service.js';
import { HealthController } from './health.controller.js';
import { MiniappController } from './miniapp/miniapp.controller.js';
import { MiniappService } from './miniapp/miniapp.service.js';
import { MINIAPP_CONFIG } from './miniapp/miniapp-config.js';
import type { MiniappConfig } from './miniapp/miniapp-config.js';
import { PanelTasks } from './panel/panel-tasks.js';
import { TrialsService } from './subscriptions/trials.service.js';
import { UsersService } from './users/users.service.js';

@Module({
  controllers: [HealthController, MiniappController],
  providers: [MiniappService, PanelTasks, TrialsService, UsersService],
})
class AppModule {}

export function createApp(databaseUrl: string, miniappConfig: MiniappConfig) {
  return NestFactory.create(
    {
      module: AppModule,
      providers: [
        { provide: MINIAPP_CONFIG, useValue: miniappConfig },
        {
          provide: DatabaseService,
          useFactory: () => new DatabaseService(databaseUrl),
        },
      ],
    },
    { abortOnError: false },
  );
}
