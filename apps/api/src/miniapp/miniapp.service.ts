import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { BILLING, BillingService } from '../billing/billing.service.js';
import { TrialsService } from '../subscriptions/trials.service.js';
import { UsersService } from '../users/users.service.js';
import { MINIAPP_CONFIG } from './miniapp-config.js';
import type { MiniappConfig } from './miniapp-config.js';

@Injectable()
export class MiniappService {
  constructor(
    private readonly users: UsersService,
    private readonly trials: TrialsService,
    @Inject(BILLING) private readonly billing: BillingService | null,
    @Inject(MINIAPP_CONFIG) private readonly config: MiniappConfig,
  ) {}

  async status(telegramId: number) {
    const userId = await this.users.findByTelegramId(telegramId);
    if (!this.billing) return this.trials.access(userId);
    const [access, billing] = await Promise.all([
      this.trials.access(userId), this.billing.overview(userId),
    ]);
    return { access, billing };
  }

  async renewal(telegramId: number) {
    if (!this.billing) throw new NotFoundException();
    const userId = await this.users.ensureTelegramUser(telegramId);
    return this.billing.start(userId, telegramId);
  }

  async replace(telegramId: number, id: string) {
    if (!this.billing) throw new NotFoundException();
    const userId = await this.users.findByTelegramId(telegramId);
    if (!userId) throw new NotFoundException();
    return this.billing.start(userId, telegramId, id);
  }

  async order(telegramId: number, id: string, action: 'check' | 'cancel') {
    if (!this.billing) throw new NotFoundException();
    const userId = await this.users.findByTelegramId(telegramId);
    return action === 'cancel' ? this.billing.cancel(userId, id) : this.billing.check(userId, id);
  }

  async activate(telegramId: number) {
    const userId = await this.users.ensureTelegramUser(telegramId);
    return this.trials.reserve(userId, telegramId, this.config.mainSquadUuid);
  }
}
