import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DatabaseService } from './database.service.js';
import { HealthController } from './health.controller.js';

@Module({ controllers: [HealthController] })
class AppModule {}

export function createApp(databaseUrl: string) {
  return NestFactory.create(
    {
      module: AppModule,
      providers: [
        {
          provide: DatabaseService,
          useFactory: () => new DatabaseService(databaseUrl),
        },
      ],
    },
    { abortOnError: false },
  );
}
