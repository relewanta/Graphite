import type { BillingOperatorViews } from '../billing/operator-views.js';
import { ConflictException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { BillingService, OperatorAction } from '../billing/billing.service.js';
import type { DatabaseService } from '../database.service.js';
import type { WhiteAccess } from '../panel/white-access.js';
import { gigabytesToBytes, type TrialsService } from '../subscriptions/trials.service.js';
import { lockUser, type UsersService } from '../users/users.service.js';

export class AdminOperations {
  constructor(
    private readonly db: DatabaseService, private readonly users: UsersService,
    private readonly subscriptions: TrialsService, private readonly white: WhiteAccess,
    private readonly billing: BillingService | null, private readonly billingViews: BillingOperatorViews,
    private readonly whiteEnabled: boolean,
  ) {}

  search(query: string) {
    return this.users.operatorSearch(query);
  }

  async user(id: string) {
    const identity = await this.users.operatorIdentity(id);
    if (!identity) throw new NotFoundException();
    const now = new Date();
    const access = await this.subscriptions.operatorAccess(id, now);
    const [white, payments] = await Promise.all([
      access && this.whiteEnabled ? this.white.operatorQuota(access.id, now) : null,
      this.billingViews.operatorOrders(id),
    ]);
    return { telegramId: identity.externalId, username: identity.username, access, white, payments };
  }

  async grant(actor: string, operation: string, id: string, kind: 'days' | 'gigabytes', amount: number, squad: string) {
    return this.db.client.$transaction(async (tx) => {
      // Prevent the same operation ID being applied to different users concurrently.
      await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${operation}, 604303))`;
      await lockUser(tx, id);
      const previous = await tx.adminAudit.findUnique({ where: { id: operation } });
      if (previous) {
        const requested = previous.detail;
        if (previous.target !== id || previous.actor !== actor || previous.action !== kind ||
            !requested || typeof requested !== 'object' || Array.isArray(requested) || requested.amount !== amount) {
          throw new ConflictException('Этот идентификатор уже использован для другого начисления.');
        }
        return previous;
      }
      const identity = await this.users.operatorIdentity(id, tx);
      if (!identity) throw new NotFoundException();
      const now = new Date();
      let detail;
      if (kind === 'days') {
        const result = await this.subscriptions.grantDays(tx, id, Number(identity.externalId), squad, now, amount);
        detail = { amount, previous: result.previous?.toISOString() ?? null, target: result.target.toISOString() };
      } else {
      const subscription = await this.subscriptions.activePaidSubscriptionId(tx, id, now);
        if (!subscription || !this.whiteEnabled) throw new ConflictException('Белый доступ недоступен для этого пользователя.');
        const result = await this.white.grantGigabytes(tx, subscription, BigInt(identity.externalId), gigabytesToBytes(amount), now);
        if (!result) throw new ConflictException('Превышен допустимый лимит трафика.');
        detail = { amount, ...result };
      }
      return tx.adminAudit.create({ data: { id: operation, actor, action: kind, target: id, result: 'QUEUED', detail } });
    }, { timeout: 55_000 });
  }

  problems() {
    return this.billingViews.problemOrders();
  }

  async order(actor: string, id: string, action: OperatorAction) {
    if (!this.billing) throw new ServiceUnavailableException('Биллинг выключен.');
    return this.billing.operateAs(id, action, actor);
  }

  async audit() {
    const [admin, billing] = await Promise.all([
      this.db.client.adminAudit.findMany({ orderBy: { createdAt: 'desc' }, take: 100 }),
      this.billingViews.operatorAudit(),
    ]);
    return [...admin, ...billing.map(({ orderId, ...entry }) => ({ ...entry, target: orderId, detail: null }))]
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()).slice(0, 100);
  }
}
