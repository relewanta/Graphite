import { createHash, timingSafeEqual } from 'node:crypto';
import { BadRequestException, Body, Controller, Headers, HttpCode, Inject, NotFoundException, Post, UnauthorizedException } from '@nestjs/common';
import { DatabaseService } from '../database.service.js';
import { BILLING, BillingService } from './billing.service.js';
import { parseKopecks } from './billing-values.js';
import { uuidPattern } from './platega.js';

const callbackStatuses = ['CONFIRMED', 'CANCELED', 'CHARGEBACKED', 'PARTIALLY_REFUNDED', 'DISPUTED'];

function digest(value: string) {
  return createHash('sha256').update(value).digest();
}

function callback(body: unknown) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BadRequestException();
  const data: Record<string, unknown> = Object.fromEntries(Object.entries(body));
  const { id, status, amount, currency, paymentMethod, payload, paymentLinkId, refundId, refundStatus } = data;
  if (
    typeof id !== 'string' || !uuidPattern.test(id) ||
    typeof status !== 'string' || !callbackStatuses.includes(status) ||
    typeof amount !== 'number' || parseKopecks(amount) === null ||
    typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency) ||
    typeof paymentMethod !== 'number' || !Number.isSafeInteger(paymentMethod) || paymentMethod <= 0 ||
    typeof payload !== 'string' || payload.length > 2_048 ||
    (paymentLinkId !== undefined && (typeof paymentLinkId !== 'string' || !uuidPattern.test(paymentLinkId))) ||
    (refundId !== undefined && (typeof refundId !== 'string' || !uuidPattern.test(refundId))) ||
    (refundStatus !== undefined && refundStatus !== 'Succeeded' && refundStatus !== 'Declined')
  ) throw new BadRequestException();
  return { id, status, amount, currency, paymentMethod, payload, paymentLinkId, refundId, refundStatus };
}

@Controller('api/billing/platega')
export class PlategaController {
  constructor(
    private readonly database: DatabaseService,
    @Inject(BILLING) private readonly billing: BillingService | null,
  ) {}

  @Post('callback')
  @HttpCode(200)
  async receive(
    @Headers('x-merchantid') merchantId: unknown,
    @Headers('x-secret') secret: unknown,
    @Body() input: unknown,
  ): Promise<void> {
    if (!this.billing) throw new NotFoundException();
    const config = this.billing.config;
    const validSecret = typeof secret === 'string' && timingSafeEqual(digest(secret), digest(config.secret));
    if (merchantId !== config.merchantId || !validSecret) throw new UnauthorizedException();

    const event = callback(input);
    const candidate = uuidPattern.test(event.payload) ? event.payload.toLowerCase() : null;
    const db = this.database.client;
    const order = candidate && event.paymentLinkId
      ? await db.order.findUnique({ where: { id: candidate }, select: { id: true } })
      : null;
    const orderId = order?.id ?? null;
    const paymentId = event.id.toLowerCase();
    const linkId = event.paymentLinkId?.toLowerCase() ?? null;
    const key = [candidate, linkId, paymentId, event.status, event.refundId?.toLowerCase()].join(':');
    await db.billingCallback.createMany({
      data: {
        key, orderId, linkId, paymentId, nextCheckAt: orderId ? new Date() : null,
        body: { ...event, paymentLinkId: linkId, refundId: event.refundId ?? null, refundStatus: event.refundStatus ?? null },
      },
      skipDuplicates: true,
    });
  }
}
