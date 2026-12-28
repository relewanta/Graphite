import type { DatabaseService } from '../database.service.js';
import type { TrialsService } from '../subscriptions/trials.service.js';
import type { WhiteAccess } from '../panel/white-access.js';

export class BillingOperatorViews {
  constructor(
    private readonly database: DatabaseService, private readonly subscriptions: TrialsService,
    private readonly white: WhiteAccess,
  ) {}

  async operatorOrders(userId: string) {
    return this.database.client.order.findMany({
      where: { userId }, orderBy: { sequence: 'desc' }, take: 100,
      select: { id: true, state: true, amountKopecks: true, kind: true, createdAt: true,
        payment: { select: { id: true, status: true } } },
    });
  }

  async problemOrders() {
    const orders = await this.database.client.order.findMany({
      where: { OR: [{ state: { in: ['UNKNOWN', 'REVIEW'] } }, { notices: { some: {} } }] },
      orderBy: { sequence: 'desc' }, take: 100,
      select: {
        id: true, userId: true, amountKopecks: true, telegramId: true, state: true, accessExpiresAt: true, appliedAt: true,
        payment: { select: { status: true } },
        notices: { select: { kind: true, text: true }, orderBy: { kind: 'asc' } },
      },
    });
    return Promise.all(orders.map(async ({ telegramId, notices, accessExpiresAt, appliedAt, userId, ...order }) => {
      const provisioningIssue = notices.some(({ kind }) => kind === 'access_unissued');
      const now = new Date();
      const access = provisioningIssue && appliedAt ? await this.subscriptions.operatorAccess(userId, now) : null;
      const whiteAppliedAt = access ? await this.white.lastConfirmation(access.id) : null;
      const reasons = notices.map((notice) => {
        const whiteIssue = notice.text.includes('белого аккаунта') || notice.text.includes('пакет трафика');
        const resolved = notice.kind === 'access_unissued' && !!appliedAt && (whiteIssue
          ? !!whiteAppliedAt && whiteAppliedAt >= appliedAt
          : !!access?.issued && access.state === 'ISSUED' &&
            (!accessExpiresAt || (!!access.expiresAt && access.expiresAt >= accessExpiresAt)));
        return { ...notice, resolved };
      });
      return { ...order, telegramId: telegramId.toString(), reasons: reasons.length ? reasons : [{
        kind: order.state, text: 'Требуется сверка статуса платежа.', resolved: false,
      }] };
    }));
  }

  operatorAudit() {
    return this.database.client.billingAudit.findMany({ orderBy: { createdAt: 'desc' }, take: 100 });
  }
}
