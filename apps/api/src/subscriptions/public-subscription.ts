import { Controller, Get, Inject, Injectable, Logger, Param, Req, Res } from '@nestjs/common';
import type { ClientHeaders, PanelProfile, PanelSubscriptionClient } from '../panel/subscription-client.js';
import { renderSubscription } from '../panel/subscription-client.js';
import { WhiteAccess } from '../panel/white-access.js';
import { DatabaseService } from '../database.service.js';
import type { Prisma } from '../generated/prisma/client.js';
import { lockUser } from '../users/users.service.js';
import { lockProfileDelivery } from './access-operations.js';
import { TrialsService } from './trials.service.js';
import { MINIAPP_CONFIG } from '../miniapp/miniapp-config.js';
import type { MiniappConfig } from '../miniapp/miniapp-config.js';

export const SUBSCRIPTION_PANEL = Symbol('SUBSCRIPTION_PANEL');

type ClientRequest = { method: string; headers: ClientHeaders; socket: { remoteAddress?: string } };
type ClientResponse = {
  setHeader(name: string, value: string): void;
  status(code: number): ClientResponse;
  send(body?: string): void;
};
type Result = { status: number; headers?: Headers; body?: string; white?: { problem?: string } };

@Injectable()
export class PublicSubscription {
  private readonly clients = new Map<string, number>();
  private readonly tokens = new Map<string, number>();
  private minute = 0;
  private readonly host: string;

  constructor(
    private readonly trials: TrialsService,
    private readonly database: DatabaseService,
    private readonly white: WhiteAccess,
    @Inject(SUBSCRIPTION_PANEL) private readonly panel: Pick<PanelSubscriptionClient, 'fetchProfile'> | null,
    @Inject(MINIAPP_CONFIG) private readonly config: MiniappConfig,
  ) {
    this.host = new URL(config.subscriptionOrigin).host;
  }

  private take(counts: Map<string, number>, key: string, maximum: number) {
    const count = counts.get(key) ?? 0;
    if (count >= maximum || (!count && counts.size >= 10_000)) return false;
    counts.set(key, count + 1);
    return true;
  }

  async get(token: string, request: ClientRequest, send: (result: Result) => void, now = new Date()): Promise<void> {
    if (!this.panel || request.headers.host !== this.host) return send({ status: 404 });
    if (request.method !== 'GET') return send({ status: 405, headers: new Headers({ Allow: 'GET' }) });
    const minute = Math.floor(now.getTime() / 60_000);
    if (this.minute !== minute) {
      this.minute = minute;
      this.clients.clear();
      this.tokens.clear();
    }
    const proxyAddress = request.headers['x-graphite-client-ip'];
    const client = typeof proxyAddress === 'string' ? proxyAddress : request.socket.remoteAddress ?? '';
    const limited = { status: 429, headers: new Headers({ 'Retry-After': String(60 - Math.floor(now.getTime() / 1_000) % 60) }) };
    if (!this.take(this.clients, client, 60)) return send(limited);
    if (!/^[\w-]{43}$/.test(token)) return send({ status: 404 });
    if (!this.take(this.tokens, token, 20)) return send(limited);
    const access = await this.trials.subscriptionSource(token, now);
    if (!access) return send({ status: 404 });

    const result = await this.database.client.$transaction(async (tx): Promise<Result> => {
      // Drain in-flight requests before a worker changes keys or bindings.
      await lockProfileDelivery(tx, access.id, true);
      const current = await this.trials.subscriptionSource(token, new Date(), tx);
      if (!current) return { status: 404 };
      const profile = await this.profile(token, current, request, now, tx);
      if (profile.white && await this.trials.subscriptionSource(token, new Date(), tx)) {
        await this.white.observeProfileDelivery(tx, access.id, profile.white.problem);
      }
      return profile;
    }, { timeout: 55_000 });
    if (result.status === 404) return send(result);

    // Revoke can commit during the fetch. Serialize the final check and send with revoke.
    await this.database.client.$transaction(async (tx) => {
      await lockUser(tx, access.userId);
      if (!await this.trials.subscriptionSource(token, new Date(), tx)) return send({ status: 404 });
      send(result);
    }, { timeout: 55_000 });
  }

  private async profile(token: string, access: NonNullable<Awaited<ReturnType<TrialsService['subscriptionSource']>>>,
    request: ClientRequest, now: Date, tx: Prisma.TransactionClient): Promise<Result> {
    if (!this.panel) return { status: 404 };
    const main = await this.panel.fetchProfile(access.subscriptionUrl, request.headers);
    if (main.kind === 'denied') {
      if (main.remarkBody) return { status: main.status, headers: main.headers, body: main.remarkBody };
      // Avoid a successful response with no body when the panel has no safe remark to display.
      if (main.status < 200 || main.status >= 300) return { status: main.status, headers: main.headers };
      const body = main.headers.get('x-hwid-max-devices-reached') === 'true' ? 'Лимит устройств исчерпан.'
        : main.headers.get('x-hwid-not-supported') === 'true' ? 'Клиент не передал HWID.' : 'Устройство не допущено.';
      main.headers.set('content-type', 'text/plain; charset=utf-8');
      return { status: 403, headers: main.headers, body };
    }
    if (main.kind === 'unavailable') return { status: 503, headers: main.headers };
    if (main.kind !== 'profiles') return { status: 406 };
    let white: PanelProfile | undefined;
    if (this.config.whiteEnabled) {
      try {
        const source = await this.white.profileSource(access, tx);
        if (source && source.remainingBytes > 0) {
          const whiteHeaders = { ...request.headers };
          delete whiteHeaders['x-hwid'];
          white = await this.panel.fetchProfile(source.url, whiteHeaders);
        }
      } catch {
        return this.whiteProblem('Не удалось подтвердить белый аккаунт или его квоту.');
      }
      if (white && (white.kind !== 'profiles' || white.format !== main.format)) {
        const problem = white.headers.get('x-hwid-max-devices-reached') === 'true'
          ? 'Remnawave сообщила о заполненном лимите белого аккаунта.'
          : 'Белая конфигурация отклонена, недоступна или её формат отличается.';
        return this.whiteProblem(problem, white.headers);
      }
    }
    if (access.expiresAt <= new Date()) return { status: 404 };
    const headers = main.headers;
    const userInfo = headers.get('subscription-userinfo');
    const expires = Math.floor(access.expiresAt.getTime() / 1_000);
    if (userInfo) {
      const originalExpiry = userInfo.match(/(?:^|;\s*)expire=(\d+)(?:;|$)/)?.[1];
      const expiry = originalExpiry && Number(originalExpiry) > 0 ? Math.min(Number(originalExpiry), expires) : expires;
      if (expiry <= Math.floor(now.getTime() / 1_000)) return { status: 404 };
      headers.set('subscription-userinfo', userInfo.includes('expire=')
        ? userInfo.replace(/expire=\d+/, `expire=${expiry}`) : `${userInfo}; expire=${expiry}`);
    } else {
      headers.set('subscription-userinfo', `upload=0; download=0; total=0; expire=${expires}`);
    }
    const subscription = renderSubscription(main, white?.kind === 'profiles' ? white : undefined);
    headers.set('content-type', subscription.contentType);
    headers.set('profile-web-page-url', `${this.config.subscriptionOrigin}/api/vpn/sub/${token}`);
    return { status: 200, headers, body: subscription.body, ...(this.config.whiteEnabled ? { white: {} } : {}) };
  }

  private whiteProblem(problem: string, upstream?: Headers): Result {
    const headers = new Headers();
    const retry = upstream?.get('retry-after');
    if (retry) headers.set('retry-after', retry);
    return { status: 503, headers, white: { problem } };
  }
}

@Controller('api/vpn/sub')
export class PublicSubscriptionController {
  private readonly logger = new Logger(PublicSubscriptionController.name);

  constructor(private readonly subscription: PublicSubscription) {}

  @Get(':token')
  async get(@Param('token') token: string, @Req() request: ClientRequest, @Res() response: ClientResponse) {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Referrer-Policy', 'no-referrer');
    let sent = false;
    await this.subscription.get(token, request, (result) => {
      result.headers?.forEach((value, field) => response.setHeader(field, value));
      response.status(result.status).send(result.body);
      sent = true;
    }).catch(() => {
      this.logger.error('Unable to deliver the public subscription.');
      if (!sent) response.status(503).send();
    });
  }
}
