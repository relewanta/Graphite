import { GrammyError, InputFile } from 'grammy';
import type { Api } from 'grammy';
import type { DatabaseService } from '../database.service.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { UsersService } from '../users/users.service.js';
import type { BroadcastContent } from './broadcast-content.js';

type Telegram = Pick<Api, 'sendMessage' | 'sendPhoto' | 'sendVideo'>;
type Task = { type: 'notice' | 'test' | 'delivery'; id: string; chatId: string };
const allowedState = 'PENDING';

export function queueAdminNotification(tx: Prisma.TransactionClient, text: string) {
  return tx.adminNotification.create({ data: { text } });
}

export class AdminTelegramWorker {
  constructor(
    private readonly db: DatabaseService, private readonly users: UsersService,
    private readonly api: Telegram, private readonly ownerId: string,
  ) {}

  async stalled(overdue: Date, now: Date) {
    const limits = await this.db.client.adminSendLimit.findMany({ where: { nextAt: { gt: now } }, select: { key: true } });
    const limited = new Set(limits.map(({ key }) => key));
    if (limited.has('global')) return false;
    if (!limited.has(`chat:${this.ownerId}`)) {
      const ownerTasks = await Promise.all([
        this.db.client.adminNotification.findFirst({
          where: { state: allowedState, nextAt: { lte: overdue } }, select: { id: true },
        }),
        this.db.client.broadcast.findFirst({
          where: { testState: allowedState, testNextAt: { lte: overdue } }, select: { id: true },
        }),
      ]);
      if (ownerTasks.some(Boolean)) return true;
    }
    const throttled = [...limited].filter((key) => key.startsWith('chat:')).map((key) => key.slice(5));
    return !!await this.db.client.broadcastDelivery.findFirst({
      where: {
        state: allowedState, nextAt: { lte: overdue }, chatId: { notIn: throttled },
        broadcast: { OR: [{ mediaType: null }, { fileId: { not: null } }] },
      },
      select: { broadcastId: true },
    });
  }

  async processNext(now = new Date()) {
    const task = await this.claim(now);
    if (!task) return false;
    try {
      if (task.type === 'notice') {
        const { text } = await this.db.client.adminNotification.findUniqueOrThrow({ where: { id: task.id } });
        await this.api.sendMessage(task.chatId, text);
        await this.finish(task, 'SENT');
      } else {
        const campaign = await this.db.client.broadcast.findUniqueOrThrow({
          where: { id: task.id }, select: { payload: true, mediaType: true, fileId: true, media: task.type === 'test' },
        });
        if (task.type === 'delivery' && await this.users.telegramBlocked(task.chatId)) {
          await this.finish(task, 'FAILED', 'blocked');
        } else {
          const fileId = await this.send(task, campaign);
          await this.finish(task, 'SENT', undefined, fileId);
        }
      }
    } catch (error) {
      if (error instanceof GrammyError && error.error_code === 429) {
        const retryAt = new Date(Date.now() + 1_000 * (error.parameters.retry_after ?? 60));
        await this.retry(task, retryAt, true);
      } else if (error instanceof GrammyError && error.error_code >= 400 && error.error_code < 500) {
        if (task.type === 'delivery' && error.error_code === 403 && /bot was blocked by the user/i.test(error.description)) {
          await this.users.updateTelegramBlock(task.chatId, true, now);
        }
        await this.finish(task, 'FAILED', `telegram_${error.error_code}`);
      } else if (task.type === 'notice') {
        // Login alerts favor eventual notification when the delivery outcome is ambiguous.
        await this.retry(task, new Date(Date.now() + 300_000), false);
      } else {
        console.warn('Telegram broadcast attempt has an unknown outcome.');
      }
    }
    return true;
  }

  private async claim(now: Date): Promise<Task | null> {
    return this.db.client.$transaction(async (tx) => {
      await this.lock(tx);
      if (await this.limited(tx, 'global', now)) return null;
      let task: Task | null = null;
      if (!await this.limited(tx, `chat:${this.ownerId}`, now)) {
        const notice = await tx.adminNotification.findFirst({
          where: { state: allowedState, nextAt: { lte: now } }, orderBy: { nextAt: 'asc' }, select: { id: true },
        });
        if (notice) task = { type: 'notice', id: notice.id, chatId: this.ownerId };
        else {
          const test = await tx.broadcast.findFirst({
            where: { testState: allowedState, testNextAt: { lte: now } },
            orderBy: { testNextAt: 'asc' }, select: { id: true },
          });
          if (test) task = { type: 'test', id: test.id, chatId: this.ownerId };
        }
      }
      if (!task) {
        const throttled = await tx.adminSendLimit.findMany({
          where: { key: { startsWith: 'chat:' }, nextAt: { gt: now } }, select: { key: true },
        });
        const row = await tx.broadcastDelivery.findFirst({
          where: {
            state: 'PENDING', nextAt: { lte: now }, chatId: { notIn: throttled.map(({ key }) => key.slice(5)) },
            broadcast: { OR: [{ mediaType: null }, { fileId: { not: null } }] },
          },
          orderBy: [{ nextAt: 'asc' }, { broadcastId: 'asc' }, { chatId: 'asc' }],
          select: { broadcastId: true, chatId: true },
        });
        if (!row) return null;
        task = { type: 'delivery', id: row.broadcastId, chatId: row.chatId };
      }
      if (task.type === 'notice') {
        // The delayed next attempt also covers a worker crash before the alert is acknowledged.
        await tx.adminNotification.update({
          where: { id: task.id }, data: { nextAt: new Date(now.getTime() + 300_000), attempts: { increment: 1 } },
        });
      } else if (task.type === 'test') {
        const claimed = await tx.broadcast.updateMany({
          where: { id: task.id, testState: 'PENDING' }, data: { testState: 'UNKNOWN' },
        });
        if (!claimed.count) return null;
      } else {
        // Commit the attempt before calling Telegram. A lost response must never be replayed.
        await tx.broadcastDelivery.update({
          where: { broadcastId_chatId: { broadcastId: task.id, chatId: task.chatId } }, data: { state: 'UNKNOWN' },
        });
      }
      await this.limit(tx, 'global', new Date(now.getTime() + 50));
      await this.limit(tx, `chat:${task.chatId}`, new Date(now.getTime() + 1_000));
      return task;
    });
  }

  private async send(task: Task, row: { payload: Prisma.JsonValue; mediaType: string | null; fileId: string | null; media?: Uint8Array | null }) {
    const { text, entities, keyboard } = row.payload as unknown as BroadcastContent;
    if (!row.mediaType) {
      await this.api.sendMessage(task.chatId, text, { entities, reply_markup: keyboard });
      return null;
    }
    const media = row.fileId ?? (row.media && new InputFile(row.media, row.mediaType === 'photo' ? 'photo' : 'video.mp4'));
    if (!media) throw new Error('Missing broadcast media.');
    const options = { caption: text, caption_entities: entities, reply_markup: keyboard };
    if (row.mediaType === 'photo') {
      const photo = await this.api.sendPhoto(task.chatId, media, options);
      return photo.photo.at(-1)?.file_id ?? null;
    }
    const video = await this.api.sendVideo(task.chatId, media, options);
    return video.video.file_id;
  }

  private finish(task: Task, state: 'SENT' | 'FAILED', reason?: string, fileId?: string | null) {
    if (task.type === 'test') {
      return this.db.client.$transaction(async (tx) => {
        await tx.broadcast.update({
          where: { id: task.id }, data: {
            testState: state, ...(fileId ? { fileId, media: null } : {}),
          },
        });
        if (fileId) await tx.broadcastDelivery.updateMany({
          where: { broadcastId: task.id, chatId: task.chatId, state: 'COPY' }, data: { state: 'SENT' },
        });
      });
    }
    if (task.type === 'notice') {
      return this.db.client.adminNotification.update({ where: { id: task.id }, data: { state } });
    }
    return this.db.client.broadcastDelivery.update({
      where: { broadcastId_chatId: { broadcastId: task.id, chatId: task.chatId } }, data: { state, reason },
    });
  }

  private async retry(task: Task, nextAt: Date, flood: boolean) {
    await this.db.client.$transaction(async (tx) => {
      await this.lock(tx);
      if (flood && !await this.limited(tx, 'global', nextAt)) await this.limit(tx, 'global', nextAt);
      if (task.type === 'notice') await tx.adminNotification.update({ where: { id: task.id }, data: { nextAt } });
      else if (task.type === 'test') await tx.broadcast.update({
        where: { id: task.id }, data: { testState: 'PENDING', testNextAt: nextAt },
      });
      else await tx.broadcastDelivery.update({
        where: { broadcastId_chatId: { broadcastId: task.id, chatId: task.chatId } }, data: { state: 'PENDING', nextAt },
      });
    });
  }

  private async lock(tx: Prisma.TransactionClient) {
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(604302)`;
  }

  private async limited(tx: Prisma.TransactionClient, key: string, now: Date) {
    const limit = await tx.adminSendLimit.findUnique({ where: { key } });
    return !!limit && limit.nextAt > now;
  }

  private limit(tx: Prisma.TransactionClient, key: string, nextAt: Date) {
    return tx.adminSendLimit.upsert({ where: { key }, create: { key, nextAt }, update: { nextAt } });
  }
}
