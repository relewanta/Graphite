import { Logger } from '@nestjs/common';
import { DatabaseService } from '../database.service.js';
import { PanelTasks } from '../panel/panel-tasks.js';
import { PanelError } from '../panel/remnawave.js';
import type { PanelAccount, TrialPanel } from '../panel/remnawave.js';
import { TrialsService } from './trials.service.js';

export class TrialWorker {
  private readonly logger = new Logger(TrialWorker.name);

  constructor(
    private readonly database: DatabaseService,
    private readonly tasks: PanelTasks,
    private readonly trials: TrialsService,
    private readonly panel: TrialPanel,
  ) {}

  async processNext(now = new Date()): Promise<boolean> {
    const task = await this.tasks.claim(now);
    if (!task) {
      return false;
    }

    let account: PanelAccount | undefined;
    let outcome: 'DONE' | 'FAILED' | Date = 'FAILED';
    if (task.expiresAt > now) {
      try {
        account = await this.panel.findTrial(task) ?? await this.panel.createTrial(task);
        outcome = 'DONE';
      } catch (error) {
        const reason = error instanceof PanelError ? error.message : 'Unexpected panel error.';
        if (!(error instanceof PanelError) || error.retryable) {
          const delay = Math.min(5_000 * 2 ** (task.attempts - 1), 300_000);
          outcome = new Date(now.getTime() + delay);
        }
        this.logger.warn(`Trial task ${task.id}: ${reason}`);
      }
    } else {
      this.logger.warn(`Trial task ${task.id} expired before confirmation.`);
    }

    await this.database.client.$transaction(async (tx) => {
      if (await this.tasks.finish(tx, task, outcome)) {
        if (account) {
          await this.trials.confirm(tx, task.subscriptionId, task.expiresAt, account);
        } else if (outcome === 'FAILED') {
          await this.trials.fail(tx, task.subscriptionId);
        }
      }
    });
    return true;
  }
}
