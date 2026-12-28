import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import type { DatabaseService } from '../database.service.js';
import type { UsersService } from '../users/users.service.js';
import type { Prisma } from '../generated/prisma/client.js';
import { messageContent, uploadType } from './broadcast-content.js';
import type { Upload } from './broadcast-content.js';

const summary = {
  id: true, audience: true, mediaType: true, fileId: true, testState: true, launchedAt: true, createdAt: true,
} as const;

export class Broadcasts {
  constructor(private readonly db: DatabaseService, private readonly users: UsersService, private readonly miniappUrl: string, private readonly ownerId: string) {}

  async create(id: string, actor: string, raw: string, upload?: Upload) {
    let details: unknown;
    try {
      details = JSON.parse(raw);
    } catch {
      throw new BadRequestException('Неверные данные рассылки.');
    }
    const mediaType = upload ? uploadType(upload) : null;
    const payload = messageContent(details, !!mediaType, this.miniappUrl);
    await this.db.client.broadcast.createMany({
      data: { id, actor, audience: 'all', mediaType, media: upload ? new Uint8Array(upload.buffer) : undefined, payload: payload as unknown as Prisma.InputJsonValue },
      skipDuplicates: true,
    });
    return this.status(id);
  }

  async list() {
    return this.db.client.broadcast.findMany({ select: summary, orderBy: { createdAt: 'desc' }, take: 30 });
  }

  async status(id: string) {
    const campaign = await this.db.client.broadcast.findUnique({ where: { id }, select: summary });
    if (!campaign) throw new NotFoundException();
    const counts = await this.db.client.broadcastDelivery.groupBy({
      by: ['state'], where: { broadcastId: id }, _count: { _all: true },
    });
    const count = (state: string) => counts.find((item) => item.state === state)?._count._all ?? 0;
    return {
      ...campaign, pending: count('PENDING') + (campaign.testState === 'PENDING' ? count('COPY') : 0),
      sent: count('SENT'), failed: count('FAILED') + (campaign.testState === 'FAILED' ? count('COPY') : 0),
      unknown: count('UNKNOWN') + (campaign.testState === 'UNKNOWN' ? count('COPY') : 0),
    };
  }

  async test(id: string) {
    await this.db.client.$transaction(async (tx) => {
      await this.lock(tx, id);
      const campaign = await tx.broadcast.findUnique({ where: { id }, select: summary });
      if (!campaign) throw new NotFoundException();
      if (campaign.testState === 'PENDING' || campaign.testState === 'UNKNOWN' || campaign.testState === 'SENT') return;
      if (campaign.mediaType && !campaign.fileId && campaign.createdAt.getTime() < Date.now() - 86_400_000) {
        throw new ConflictException('Срок хранения файла истёк. Загрузите его снова.');
      }
      await tx.broadcast.update({ where: { id }, data: { testState: 'PENDING', testNextAt: new Date() } });
    });
    return this.status(id);
  }

  async launch(id: string, actor: string, audience: 'all' | 'active') {
    await this.db.client.$transaction(async (tx) => {
      await this.lock(tx, id);
      const campaign = await tx.broadcast.findUnique({ where: { id }, select: summary });
      if (!campaign) throw new NotFoundException();
      if (campaign.launchedAt) return;
      if (campaign.mediaType && !campaign.fileId && campaign.testState === 'UNKNOWN') {
        throw new ConflictException('Статус загрузки неизвестен. Проверьте личный чат и создайте новый черновик.');
      }
      const now = new Date();
      if (campaign.mediaType && !campaign.fileId && campaign.createdAt.getTime() < now.getTime() - 86_400_000) {
        throw new ConflictException('Срок хранения файла истёк. Загрузите его снова.');
      }
      const needsUpload = !!campaign.mediaType && !campaign.fileId;
      await tx.broadcast.update({
        where: { id }, data: {
          launchedAt: now, audience, ...(needsUpload ? { testState: 'PENDING', testNextAt: now } : {}),
        },
      });
      const recipients = await this.users.snapshotBroadcastRecipients(tx, now, audience === 'active');
      for (let offset = 0; offset < recipients.length; offset += 1_000) {
        await tx.broadcastDelivery.createMany({
          data: recipients.slice(offset, offset + 1_000).map((chatId) => ({
            broadcastId: id, chatId, state: needsUpload && chatId === this.ownerId ? 'COPY' : 'PENDING',
          })),
        });
      }
      await tx.adminAudit.create({ data: { actor, target: id, action: 'broadcast_launch', result: 'QUEUED', detail: { audience } } });
    }, { timeout: 55_000 });
    return this.status(id);
  }

  private async lock(tx: Prisma.TransactionClient, id: string) {
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${id}, 604304))`;
  }
}
