import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { BILLING, BillingService } from '../billing/billing.service.js';
import { ReminderHistory } from '../notifications/subscription-reminders.js';
import { WhiteAccess } from '../panel/white-access.js';
import { AccessOperations } from '../subscriptions/access-operations.js';
import { TrialsService } from '../subscriptions/trials.service.js';
import { UsersService } from '../users/users.service.js';
import { MINIAPP_CONFIG } from './miniapp-config.js';
import type { MiniappConfig } from './miniapp-config.js';

@Injectable()
export class MiniappService {
  constructor(
    private readonly users: UsersService,
    private readonly reminders: ReminderHistory,
    private readonly trials: TrialsService,
    private readonly white: WhiteAccess,
    private readonly accessOperations: AccessOperations,
    @Inject(BILLING) private readonly billing: BillingService | null,
    @Inject(MINIAPP_CONFIG) private readonly config: MiniappConfig,
  ) {}

  async status(telegramId: number, profile?: { username: string | null; observedAt: Date }) {
    const userId = profile
      ? await this.users.observeTelegram(telegramId, profile.username, profile.observedAt)
      : await this.users.findByTelegramId(telegramId);
    if (!this.billing && !this.config.whiteEnabled) return this.trials.access(userId, this.config.subscriptionOrigin);
    const now = new Date();
    const [access, billing, confirmed] = await Promise.all([
      this.trials.access(userId, this.config.subscriptionOrigin, now), this.billing?.overview(userId) ?? null,
      this.config.whiteEnabled && userId ? this.trials.confirmedAccess(userId, now) : null,
    ]);
    if (!this.config.whiteEnabled) return { access, billing };

    const status = confirmed ? await this.white.status(confirmed.id, now) : { status: 'unissued' as const };
    const packages = this.billing?.config.whitePackages ?? [];
    return { access, billing, white: { ...status, packages, package: packages[0] ?? null, canBuy: !!confirmed && packages.length > 0 } };
  }

  async statusWithOnboarding(telegramId: number, profile: { username: string | null; observedAt: Date }) {
    const [status, onboardingDone] = await Promise.all([
      this.status(telegramId, profile), this.users.onboardingDone(telegramId),
    ]);
    return 'access' in status ? { ...status, onboardingDone } : { access: status, billing: null, onboardingDone };
  }

  async completeOnboarding(telegramId: number) {
    await this.users.completeOnboarding(telegramId);
    return { onboardingDone: true };
  }

  async history(telegramId: number) {
    const userId = await this.users.findByTelegramId(telegramId);
    if (!userId) return { payments: [], reminders: [] };
    const [payments, reminders] = await Promise.all([
      this.billing?.history(userId) ?? [],
      this.reminders.sentTo(userId, telegramId),
    ]);
    return { payments, reminders };
  }

  async whiteQuota(telegramId: number) {
    if (!this.config.whiteEnabled) return { quota: null };
    const userId = await this.users.findByTelegramId(telegramId);
    const now = new Date();
    const confirmed = userId ? await this.trials.confirmedAccess(userId, now) : null;
    return { quota: confirmed ? await this.white.quota(confirmed.id, now) : null };
  }

  async buyWhitePackage(telegramId: number, bytes?: number) {
    if (!this.config.whiteEnabled || !this.billing?.config.whitePackages?.length) throw new NotFoundException();
    const userId = await this.users.ensureTelegramUser(telegramId);
    return this.billing.start(userId, telegramId, undefined, 'TRAFFIC_PACKAGE', undefined, bytes);
  }

  async devices(telegramId: number) {
    const userId = await this.users.findByTelegramId(telegramId);
    if (!userId) throw new NotFoundException();
    return this.accessOperations.list(userId);
  }

  async accessOperation(telegramId: number, operationId?: string) {
    const userId = await this.users.findByTelegramId(telegramId);
    if (!userId) {
      if (operationId) throw new NotFoundException();
      return null;
    }
    return this.accessOperations.status(userId, operationId);
  }

  async changeAccess(telegramId: number, requestId: string, deviceId: string | null) {
    const userId = await this.users.findByTelegramId(telegramId);
    if (!userId) throw new NotFoundException();
    return this.accessOperations.start(userId, requestId, deviceId);
  }

  async buyDevices(telegramId: number, quantity: number) {
    if (!this.billing) throw new NotFoundException();
    const userId = await this.users.findByTelegramId(telegramId);
    if (!userId) throw new NotFoundException();
    return this.billing.start(userId, telegramId, undefined, 'DEVICE_ADDON', quantity);
  }

  async reduceDevices(telegramId: number, limit: number | null) {
    if (!this.billing) throw new NotFoundException();
    const userId = await this.users.findByTelegramId(telegramId);
    if (!userId) throw new NotFoundException();
    await this.trials.setReduction(userId, limit, new Date());
    return { ok: true };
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
    return this.trials.reserve(userId, telegramId, this.config.mainSquadUuid, this.config.subscriptionOrigin);
  }
}
