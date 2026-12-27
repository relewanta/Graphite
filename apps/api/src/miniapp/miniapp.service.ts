import { Inject, Injectable } from '@nestjs/common';
import { TrialsService } from '../subscriptions/trials.service.js';
import { UsersService } from '../users/users.service.js';
import { MINIAPP_CONFIG } from './miniapp-config.js';
import type { MiniappConfig } from './miniapp-config.js';

@Injectable()
export class MiniappService {
  constructor(
    private readonly users: UsersService,
    private readonly trials: TrialsService,
    @Inject(MINIAPP_CONFIG) private readonly config: MiniappConfig,
  ) {}

  async status(telegramId: number) {
    const userId = await this.users.findByTelegramId(telegramId);
    return this.trials.status(userId);
  }

  async activate(telegramId: number) {
    const userId = await this.users.ensureTelegramUser(telegramId);
    return this.trials.reserve(userId, telegramId, this.config.mainSquadUuid);
  }
}
