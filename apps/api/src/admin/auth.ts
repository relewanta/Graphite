import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { hash, verify as verifyPassword } from 'argon2';
import { HttpException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { verify } from 'otplib';
import type { DatabaseService } from '../database.service.js';
import { readMiniappUrl, readMainSquadUuid, readOperatorTelegramId } from '../env.js';

const sessionSeconds = 8 * 60 * 60;
const cookieName = '__Host-graphite-admin';
const token = () => randomBytes(32).toString('base64url');
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

export const loginPattern = /^[a-z0-9][a-z0-9_.-]{2,63}$/;
export const passwordValid = (password: string) => password.length >= 12 && Buffer.byteLength(password) <= 256;
export const passwordHash = (password: string) => hash(password);
export const sessionCookie = (value = '') =>
  `${cookieName}=${value}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${value ? sessionSeconds : 0}`;

export function readAdminConfig(env: NodeJS.ProcessEnv) {
  const raw = env.ADMIN_TOTP_ENCRYPTION_KEY?.trim();
  if (!raw) return null;
  const key = Buffer.from(raw, 'base64');
  if (key.length !== 32 || key.toString('base64') !== raw) throw new Error('Invalid ADMIN_TOTP_ENCRYPTION_KEY.');
  const url = new URL(env.ADMIN_URL || 'https://admin.kalitka.stream');
  if (url.protocol !== 'https:' || url.username || url.password || url.href !== `${url.origin}/`) throw new Error('Invalid ADMIN_URL.');
  return {
    key, origin: url.origin, host: url.host,
    operatorId: readOperatorTelegramId(env), miniappUrl: readMiniappUrl(env), squad: readMainSquadUuid(env),
  };
}
export type AdminConfig = NonNullable<ReturnType<typeof readAdminConfig>>;

export function sealSecret(secret: string, key: Buffer) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
}

function openSecret(value: string, key: Buffer) {
  const bytes = Buffer.from(value, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
  decipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
}

export async function totpStep(secret: string, code: string, afterTimeStep?: number) {
  if (!/^\d{6}$/.test(code)) return null;
  const result = await verify({ secret, token: code, epochTolerance: [30, 0], afterTimeStep });
  return result.valid && 'epoch' in result ? Math.floor(result.epoch / 30) : null;
}

type Headers = Record<string, string | string[] | undefined>;
export interface AdminRequest {
  headers: Headers;
  socket: { remoteAddress?: string };
}

export class AdminAuth {
  private dummyHash?: Promise<string>;
  constructor(private readonly db: DatabaseService, private readonly config: AdminConfig | null) {}

  checkHost(headers: Headers) {
    if (!this.config || headers.host !== this.config.host) throw new NotFoundException();
    return this.config;
  }

  checkOrigin(headers: Headers) {
    if (headers.origin !== this.checkHost(headers).origin) throw new HttpException('Запрос отклонён.', 403);
  }

  async signIn(request: AdminRequest, login: string, password: string, code: string) {
    const config = this.checkHost(request.headers);
    this.checkOrigin(request.headers);
    const ip = typeof request.headers['x-graphite-client-ip'] === 'string'
      ? request.headers['x-graphite-client-ip'].slice(0, 64) : request.socket.remoteAddress ?? 'unknown';
    const now = new Date();
    const since = new Date(now.getTime() - 15 * 60_000);
    const account = await this.db.client.adminAccount.findUnique({ where: { login } });
    const permitted = await this.db.client.$transaction(async (tx) => {
      // Serialize reservation so concurrent requests count against the same limit.
      await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(604301)`;
      await tx.adminLoginAttempt.deleteMany({ where: { createdAt: { lt: since } } });
      await tx.adminSession.deleteMany({ where: { expiresAt: { lte: now } } });
      if (await tx.adminLoginAttempt.count({ where: { createdAt: { gte: since } } }) >= 60 ||
          await tx.adminLoginAttempt.count({ where: { ip, createdAt: { gte: since } } }) >= 15 ||
          await tx.adminLoginAttempt.count({ where: { login, createdAt: { gte: since } } }) >= 5) return false;
      await tx.adminLoginAttempt.create({ data: { ip, login, createdAt: now } });
      return true;
    });
    if (!permitted) throw new HttpException('Слишком много попыток. Попробуйте позже.', 429);
    const passwordMatches = await verifyPassword(account?.passwordHash ?? await (this.dummyHash ??= passwordHash(token())), password);
    const step = passwordMatches && account
      ? await totpStep(openSecret(account.totpSecret, config.key), code, account.lastStep) : null;
    if (!account || step === null) throw new UnauthorizedException('Неверные данные для входа.');
    const value = token();
    const csrf = token();
    await this.db.client.$transaction(async (tx) => {
      const updated = await tx.adminAccount.updateMany({
        where: { login, revision: account.revision, lastStep: { lt: step } },
        data: { lastStep: step },
      });
      if (!updated.count) throw new UnauthorizedException('Неверные данные для входа.');
      await tx.adminSession.create({
        data: { tokenHash: digest(value), login, csrf, expiresAt: new Date(now.getTime() + sessionSeconds * 1_000) },
      });
      await tx.adminAudit.create({ data: { actor: login, action: 'login', target: login, result: 'OK' } });
      await tx.adminNotification.create({ data: { text: `Вход в админку Graphite: ${login}\n${now.toISOString()}` } });
    });
    return { value, csrf, login };
  }

  async session(headers: Headers, mutation = false) {
    this.checkHost(headers);
    const values = typeof headers.cookie === 'string'
      ? headers.cookie.split(';').map((part) => part.trim()).filter((part) => part.startsWith(`${cookieName}=`)) : [];
    const value = values.length === 1 ? values[0].slice(cookieName.length + 1) : '';
    if (!/^[\w-]{43}$/.test(value)) throw new UnauthorizedException();
    const session = await this.db.client.adminSession.findUnique({ where: { tokenHash: digest(value) } });
    if (!session || session.expiresAt <= new Date()) throw new UnauthorizedException();
    if (mutation) {
      this.checkOrigin(headers);
      const supplied = headers['x-csrf-token'];
      if (typeof supplied !== 'string' || Buffer.byteLength(supplied) !== Buffer.byteLength(session.csrf) ||
          !timingSafeEqual(Buffer.from(supplied), Buffer.from(session.csrf))) throw new HttpException('Запрос отклонён.', 403);
    }
    return session;
  }

  async signOut(session: { login: string; tokenHash: string }, all: boolean) {
    await this.db.client.$transaction(async (tx) => {
      if (all) await tx.adminAccount.update({ where: { login: session.login }, data: { revision: { increment: 1 } } });
      await tx.adminSession.deleteMany({ where: all ? { login: session.login } : { tokenHash: session.tokenHash } });
      await tx.adminAudit.create({
        data: { actor: session.login, action: all ? 'logout_all' : 'logout', target: session.login, result: 'OK' },
      });
    });
  }
}
