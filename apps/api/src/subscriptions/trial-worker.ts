import { Logger } from '@nestjs/common';
import { DatabaseService } from '../database.service.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PanelTasks } from '../panel/panel-tasks.js';
import { PanelError, TRIAL_DEVICE_LIMIT } from '../panel/remnawave.js';
import type { PanelAccount, TrialPanel } from '../panel/remnawave.js';
import { lockUser } from '../users/users.service.js';
import { TrialsService } from './trials.service.js';

export class TrialWorker {
  private readonly logger = new Logger(TrialWorker.name);

  constructor(
    private readonly database: DatabaseService,
    private readonly tasks: PanelTasks,
    private readonly trials: TrialsService,
    private readonly panel: TrialPanel,
    private readonly reportPaidFailure?: (tx: Prisma.TransactionClient, userId: string, expiresAt: Date | null) => Promise<void>,
  ) {}

  async processNext(now = new Date()): Promise<boolean> {
    await this.trials.advanceDeviceChanges(now);
    const candidate = await this.tasks.next(now);
    if (!candidate) return false;

    const target = await this.trials.provisioningTarget(candidate.subscriptionId);
    if (!candidate.expiresAt) {
      // A retry after a crash must look for the original trial expiry in Remnawave.
      await this.database.client.$transaction(async (tx) => {
        await lockUser(tx, target.userId);
        await this.tasks.prepareTrialExpiry(tx, candidate.id, now);
      }, { timeout: 55_000 });
    }
    // Hold the same lock as payment application until the panel write finishes.
    return this.database.client.$transaction(async (tx) => {
      await lockUser(tx, target.userId);
      if (await this.trials.rotationPending(candidate.subscriptionId, tx)) return false;
      const task = await this.tasks.claim(tx, candidate.id, now);
      if (!task) return false;

      let account: PanelAccount | undefined;
      let outcome: 'DONE' | 'FAILED' | Date = 'FAILED';
      const {
        paidUntil, manualUntil, panelUserId, expiresAt, deviceLimit, deviceResetRevision, confirmedResetRevision,
      } = await this.trials.provisioningTarget(task.subscriptionId, tx);
      const paid = paidUntil !== null;
      const extension = paid || manualUntil !== null;
      if (extension || task.expiresAt > now) {
        try {
          if (extension) {
            if (!this.panel.provisionPaid) throw new Error('Paid provisioning is unavailable.');
            const updated = await this.panel.provisionPaid(task, panelUserId, deviceLimit);
            if (panelUserId !== null && confirmedResetRevision < deviceResetRevision) {
              if (!this.panel.resetDevices) throw new Error('Remnawave device reset is unavailable.');
              await this.panel.resetDevices(updated.id);
            }
            account = updated;
          } else {
            account = await this.panel.findTrial(task) ?? await this.panel.createTrial(task);
          }
          outcome = 'DONE';
        } catch (error) {
          const reason = error instanceof PanelError ? error.message : 'Unexpected panel error.';
          if (extension || !(error instanceof PanelError) || error.retryable) {
            const delay = Math.min(5_000 * 2 ** (task.attempts - 1), 300_000);
            outcome = new Date(now.getTime() + delay);
          }
          if (paid && (task.attempts >= 3 || (error instanceof PanelError && !error.retryable))) {
            await this.reportPaidFailure?.(tx, target.userId, expiresAt);
          }
          this.logger.warn(`Panel task ${task.id}: ${reason}`);
        }
      } else {
        this.logger.warn(`Trial task ${task.id} expired before confirmation.`);
      }

      if (await this.tasks.finish(tx, task, outcome)) {
        if (account) {
          await this.trials.confirm(tx, task.subscriptionId, task.expiresAt, account, task.telegramId, !paid, now, {
            limit: paid || manualUntil !== null ? deviceLimit : TRIAL_DEVICE_LIMIT, resetRevision: deviceResetRevision,
          });
        } else if (outcome === 'FAILED') {
          await this.trials.fail(tx, task.subscriptionId);
        }
      }
      return true;
    }, { timeout: 55_000 });
  }
}
