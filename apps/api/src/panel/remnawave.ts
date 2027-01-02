import contract from '@remnawave/backend-contract';
import type { ClaimedTrial } from './panel-tasks.js';

const { CreateUserCommand, DeleteAllUserHwidDevicesCommand, DeleteUserHwidDeviceCommand, DisableUserCommand, GetUserHwidDevicesCommand, RevokeUserSubscriptionCommand, ERRORS, GetUserByUsernameCommand, UpdateUserCommand } = contract;
const DEVICE_LIMIT = 3;
export const TRIAL_DEVICE_LIMIT = 1;
const TRAFFIC_LIMIT_BYTES = 0;

export interface PanelAccount {
  id: number;
  subscriptionUrl: string;
}

type RemnawaveUser = ReturnType<typeof CreateUserCommand.ResponseSchema.parse>['response'];
type AccountIdentity = { username: string; telegramId: bigint };

export interface WhiteTarget extends AccountIdentity {
  squadUuid: string;
  expiresAt: Date;
  limitBytes: bigint;
  panelUserId: bigint | null;
}

export interface WhitePanel {
  provisionWhite(target: WhiteTarget): Promise<PanelAccount>;
  disableWhiteDeviceLimit?(identity: AccountIdentity, id: bigint): Promise<void>;
  whiteTraffic(identity: AccountIdentity, id: bigint, expected?: WhiteTarget): Promise<{ limitBytes: number; usedBytes: number }>;
}

export interface TrialPanel {
  findTrial(trial: ClaimedTrial): Promise<PanelAccount | null>;
  createTrial(trial: ClaimedTrial): Promise<PanelAccount>;
  provisionPaid?(task: ClaimedTrial, panelUserId: bigint | null, deviceLimit?: number): Promise<PanelAccount>;
  resetDevices?(id: number): Promise<void>;
}

interface PanelEndpoint {
  method: 'GET' | 'POST' | 'PATCH';
  path: string;
}

export class PanelError extends Error {
  constructor(endpoint: PanelEndpoint, message: string, readonly retryable: boolean, readonly status?: number) {
    super(`${endpoint.method} ${endpoint.path}: ${message}`);
  }
}

export class RemnawaveClient implements TrialPanel, WhitePanel {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  async availability(): Promise<'ok' | 'unavailable' | 'authorization'> {
    try {
      // The authenticated lookup also validates the response when this reserved name does not exist.
      await this.findUser('graphite_monitor_probe', 4_000);
      return 'ok';
    } catch (error) {
      return error instanceof PanelError && (error.status === 401 || error.status === 403)
        ? 'authorization' : 'unavailable';
    }
  }

  async findTrial(trial: ClaimedTrial): Promise<PanelAccount | null> {
    return this.lookup(trial, true, TRIAL_DEVICE_LIMIT);
  }

  private async lookup(trial: ClaimedTrial, matchTerms: boolean, deviceLimit = DEVICE_LIMIT): Promise<PanelAccount | null> {
    const found = await this.findUser(trial.username);
    return found && this.checkAccount(found.endpoint, found.account, trial, matchTerms, deviceLimit);
  }

  private async findUser(username: string, timeoutMs?: number) {
    const endpoint: PanelEndpoint = { method: 'GET', path: GetUserByUsernameCommand.url(username) };
    const response = await this.request(endpoint, undefined, timeoutMs);
    if (response.status === 404) {
      const code = await this.errorCode(endpoint, response);
      if (code === ERRORS.GET_USER_BY_UNIQUE_FIELDS_NOT_FOUND.code || code === ERRORS.USER_NOT_FOUND.code) {
        return null;
      }
    }
    if (response.status !== 200) {
      throw this.httpError(endpoint, response.status);
    }
    const result = GetUserByUsernameCommand.ResponseSchema.safeParse(await this.json(endpoint, response));
    if (!result.success) {
      throw new PanelError(endpoint, 'Unexpected Remnawave lookup response.', true);
    }
    return { endpoint, account: result.data.response };
  }

  async createTrial(trial: ClaimedTrial): Promise<PanelAccount> {
    const created = await this.createUser(trial, this.accountTerms(trial, TRIAL_DEVICE_LIMIT));
    return this.checkAccount(created.endpoint, created.account, trial, true, TRIAL_DEVICE_LIMIT);
  }

  private async createUser(identity: AccountIdentity, terms: ReturnType<RemnawaveClient['accountTerms']>) {
    // The contract appends an empty route segment for the collection endpoint.
    const endpoint: PanelEndpoint = { method: 'POST', path: CreateUserCommand.url.replace(/\/$/, '') };
    const body = { username: identity.username, telegramId: Number(identity.telegramId), ...terms };
    if (!CreateUserCommand.RequestBodySchema.safeParse(body).success) {
      throw new PanelError(endpoint, 'Invalid Remnawave trial payload.', false);
    }
    const response = await this.request(endpoint, body);
    if (
      response.status === 400 &&
      await this.errorCode(endpoint, response) === ERRORS.USER_USERNAME_ALREADY_EXISTS.code
    ) {
      throw new PanelError(endpoint, 'Remnawave username already exists. Reconciliation required.', true);
    }
    if (response.status !== 201) {
      throw this.httpError(endpoint, response.status);
    }
    const result = CreateUserCommand.ResponseSchema.safeParse(await this.json(endpoint, response));
    if (!result.success) {
      throw new PanelError(endpoint, 'Unexpected Remnawave creation response.', true);
    }
    return { endpoint, account: result.data.response };
  }

  async provisionPaid(task: ClaimedTrial, panelUserId: bigint | null, deviceLimit = DEVICE_LIMIT): Promise<PanelAccount> {
    const existingId = panelUserId === null ? (await this.lookup(task, false))?.id : Number(panelUserId);
    const terms = this.accountTerms(task, deviceLimit);
    const result = existingId === undefined
      ? await this.createUser(task, terms)
      : await this.updateUser(existingId, terms);
    return this.checkAccount(result.endpoint, result.account, task, true, deviceLimit);
  }

  private async updateUser(existingId: number, patch: Partial<Omit<ReturnType<RemnawaveClient['accountTerms']>, 'status'>> & { status?: 'ACTIVE' | 'DISABLED' }) {
    const endpoint: PanelEndpoint = { method: 'PATCH', path: UpdateUserCommand.url.replace(/\/$/, '') };
    const body = { id: existingId, ...patch };
    if (!Number.isSafeInteger(existingId) || !UpdateUserCommand.RequestBodySchema.safeParse(body).success) {
      throw new PanelError(endpoint, 'Invalid Remnawave paid access payload.', false);
    }
    const response = await this.request(endpoint, body);
    if (response.status !== 200) throw this.httpError(endpoint, response.status);
    const result = UpdateUserCommand.ResponseSchema.safeParse(await this.json(endpoint, response));
    if (!result.success || result.data.response.id !== existingId) {
      throw new PanelError(endpoint, 'Unexpected Remnawave update response.', true);
    }
    return { endpoint, account: result.data.response };
  }

  private accountTerms(task: Pick<ClaimedTrial, 'expiresAt' | 'mainSquadUuid'>, deviceLimit = DEVICE_LIMIT) {
    return {
      status: 'ACTIVE' as const,
      expireAt: task.expiresAt.toISOString(),
      trafficLimitBytes: TRAFFIC_LIMIT_BYTES,
      trafficLimitStrategy: 'NO_RESET' as const,
      hwidDeviceLimit: deviceLimit,
      activeInternalSquads: [task.mainSquadUuid],
    };
  }

  async provisionWhite(target: WhiteTarget): Promise<PanelAccount> {
    const terms = {
      ...this.accountTerms({ expiresAt: target.expiresAt, mainSquadUuid: target.squadUuid }, 0),
      trafficLimitBytes: Number(target.limitBytes),
    };
    if (!Number.isSafeInteger(terms.trafficLimitBytes) || terms.trafficLimitBytes <= 0) {
      throw new PanelError({ method: 'PATCH', path: '/api/users' }, 'Invalid white traffic limit.', false);
    }

    const found = await this.findUser(target.username);
    if (!found && target.panelUserId === null) {
      const created = await this.createUser(target, terms);
      return this.checkWhite(created.endpoint, created.account, target);
    }
    if (!found) {
      throw new PanelError({ method: 'GET', path: GetUserByUsernameCommand.url(target.username) },
        'Existing white user was not found.', false);
    }
    this.accountIdentity(found.endpoint, found.account, target, target.panelUserId);
    const { limitBytes, usedBytes } = this.traffic(found.endpoint, found.account);
    if (limitBytes > terms.trafficLimitBytes) {
      throw new PanelError(found.endpoint, 'White traffic limit exceeds the reserved limit.', false);
    }

    const available = usedBytes < terms.trafficLimitBytes;
    if (this.matchesWhite(found.account, target) &&
        (available ? found.account.status === 'ACTIVE' : found.account.status !== 'ACTIVE')) {
      return this.checkWhite(found.endpoint, found.account, target);
    }

    // Remnawave reactivates LIMITED users when the limit rises, even if they already used the new quota.
    if (!available && found.account.status === 'LIMITED' && limitBytes < terms.trafficLimitBytes) {
      const endpoint: PanelEndpoint = { method: 'POST', path: DisableUserCommand.url(String(found.account.id)) };
      const response = await this.request(endpoint);
      if (response.status !== 200) throw this.httpError(endpoint, response.status);
      const result = DisableUserCommand.ResponseSchema.safeParse(await this.json(endpoint, response));
      if (!result.success || result.data.response.id !== found.account.id || result.data.response.status !== 'DISABLED') {
        throw new PanelError(endpoint, 'Unexpected white user disable response.', true);
      }
    }

    // Omitting status on an expired user may reactivate it even when its quota is exhausted.
    const { trafficLimitBytes, ...settings } = terms;
    const updated = await this.updateUser(found.account.id, {
      ...settings, status: available ? 'ACTIVE' : 'DISABLED',
      ...(limitBytes < trafficLimitBytes ? { trafficLimitBytes } : {}),
    });
    return this.checkWhite(updated.endpoint, updated.account, target);
  }

  async devices(id: number) {
    const endpoint: PanelEndpoint = { method: 'GET', path: GetUserHwidDevicesCommand.url(String(id)) };
    const response = await this.request(endpoint);
    if (response.status !== 200) throw this.httpError(endpoint, response.status);
    const result = GetUserHwidDevicesCommand.ResponseSchema.safeParse(await this.json(endpoint, response));
    if (!result.success || result.data.response.devices.some((device) => device.userId !== id)) {
      throw new PanelError(endpoint, 'Unexpected Remnawave device list.', true);
    }
    return result.data.response.devices;
  }

  async detachDevice(id: number, hwid: string, attachedAt: Date) {
    const current = (await this.devices(id)).find((device) => device.hwid === hwid);
    if (current?.createdAt.getTime() !== attachedAt.getTime()) return;
    const endpoint: PanelEndpoint = { method: 'POST', path: DeleteUserHwidDeviceCommand.url };
    const response = await this.request(endpoint, { userId: id, hwid });
    if (response.status !== 200) throw this.httpError(endpoint, response.status);
    const result = DeleteUserHwidDeviceCommand.ResponseSchema.safeParse(await this.json(endpoint, response));
    if (!result.success || result.data.response.devices.some((device) => device.hwid === hwid)) {
      throw new PanelError(endpoint, 'Remnawave did not confirm device removal.', true);
    }
  }

  async connectionAccount(identity: AccountIdentity, id: bigint | null): Promise<PanelAccount | null> {
    const found = await this.findUser(identity.username);
    return found ? this.accountIdentity(found.endpoint, found.account, identity, id) : null;
  }

  async rotateConnection(identity: AccountIdentity, id: bigint, previousUrl: string) {
    const current = await this.connectionAccount(identity, id);
    if (!current) throw new Error('Remnawave account missing.');
    if (current.subscriptionUrl !== previousUrl) return current;
    const endpoint: PanelEndpoint = { method: 'POST', path: RevokeUserSubscriptionCommand.url(String(id)) };
    const response = await this.request(endpoint, { revokeOnlyPasswords: false });
    if (response.status !== 200) throw this.httpError(endpoint, response.status);
    const result = RevokeUserSubscriptionCommand.ResponseSchema.safeParse(await this.json(endpoint, response));
    if (!result.success || result.data.response.subscriptionUrl === previousUrl) {
      throw new PanelError(endpoint, 'Remnawave did not confirm subscription revocation.', true);
    }
    return this.accountIdentity(endpoint, result.data.response, identity, id);
  }

  async disableWhiteDeviceLimit(identity: AccountIdentity, id: bigint): Promise<void> {
    const found = await this.findUser(identity.username);
    if (!found) throw new Error('White account missing.');
    this.accountIdentity(found.endpoint, found.account, identity, id);
    if (found.account.hwidDeviceLimit === 0) return;
    const updated = await this.updateUser(found.account.id, { hwidDeviceLimit: 0 });
    if (updated.account.hwidDeviceLimit !== 0) {
      throw new PanelError(updated.endpoint, 'Remnawave did not disable the white device limit.', true);
    }
  }

  async resetDevices(id: number): Promise<void> {
    const endpoint: PanelEndpoint = { method: 'POST', path: DeleteAllUserHwidDevicesCommand.url };
    const body = { userId: id };
    if (!DeleteAllUserHwidDevicesCommand.RequestBodySchema.safeParse(body).success) {
      throw new PanelError(endpoint, 'Invalid Remnawave device reset payload.', false);
    }
    const response = await this.request(endpoint, body);
    if (response.status !== 200) throw this.httpError(endpoint, response.status);
    const result = DeleteAllUserHwidDevicesCommand.ResponseSchema.safeParse(await this.json(endpoint, response));
    if (!result.success || result.data.response.total !== 0 || result.data.response.devices.length !== 0) {
      throw new PanelError(endpoint, 'Unexpected Remnawave device reset response.', true);
    }
  }

  async whiteTraffic(identity: AccountIdentity, id: bigint, expected?: WhiteTarget) {
    const found = await this.findUser(identity.username, 1_500);
    if (!found) throw new PanelError({ method: 'GET', path: GetUserByUsernameCommand.url(identity.username) },
      'White user was not found.', false);
    if (expected) this.checkWhite(found.endpoint, found.account, expected);
    else this.accountIdentity(found.endpoint, found.account, identity, id);
    return this.traffic(found.endpoint, found.account);
  }

  private traffic(endpoint: PanelEndpoint, account: RemnawaveUser) {
    const limitBytes = account.trafficLimitBytes;
    const usedBytes = account.userTraffic?.usedTrafficBytes;
    if (!Number.isSafeInteger(limitBytes) || limitBytes <= 0 ||
        usedBytes === undefined || !Number.isSafeInteger(usedBytes) || usedBytes < 0) {
      throw new PanelError(endpoint, 'Unexpected white traffic counters.', true);
    }
    return { limitBytes, usedBytes };
  }

  private matchesWhite(account: RemnawaveUser, target: WhiteTarget) {
    return account.expireAt.getTime() === target.expiresAt.getTime() &&
      account.trafficLimitBytes === Number(target.limitBytes) && account.trafficLimitStrategy === 'NO_RESET' &&
      account.hwidDeviceLimit === 0 && account.activeInternalSquads.length === 1 &&
      account.activeInternalSquads[0].uuid.toLowerCase() === target.squadUuid;
  }

  private checkWhite(endpoint: PanelEndpoint, account: RemnawaveUser, target: WhiteTarget) {
    const result = this.accountIdentity(endpoint, account, target, target.panelUserId);
    const { limitBytes, usedBytes } = this.traffic(endpoint, account);
    if (!this.matchesWhite(account, target) || (usedBytes < limitBytes && account.status !== 'ACTIVE')) {
      throw new PanelError(endpoint, 'White user does not match the reserved access.', true);
    }
    return result;
  }

  private checkAccount(
    endpoint: PanelEndpoint,
    account: ReturnType<typeof CreateUserCommand.ResponseSchema.parse>['response'],
    trial: ClaimedTrial,
    matchTerms = true,
    deviceLimit = DEVICE_LIMIT,
  ): PanelAccount {
    if (matchTerms && (account.status !== 'ACTIVE' || account.expireAt.getTime() !== trial.expiresAt.getTime() ||
      account.hwidDeviceLimit !== deviceLimit || account.trafficLimitBytes !== TRAFFIC_LIMIT_BYTES ||
      account.trafficLimitStrategy !== 'NO_RESET' || account.activeInternalSquads.length !== 1 ||
      account.activeInternalSquads[0].uuid.toLowerCase() !== trial.mainSquadUuid)) {
      throw new PanelError(endpoint, 'Remnawave user does not match the reserved account.', false);
    }
    return this.accountIdentity(endpoint, account, trial);
  }

  private accountIdentity(endpoint: PanelEndpoint, account: RemnawaveUser, identity: AccountIdentity, id?: bigint | null) {
    const url = URL.parse(account.subscriptionUrl);
    if (account.username !== identity.username || account.telegramId !== Number(identity.telegramId) ||
      !Number.isSafeInteger(account.id) || account.id <= 0 ||
      (id != null && id !== BigInt(account.id)) ||
      !url || url.protocol !== 'https:' || !url.hostname || url.username || url.password) {
      throw new PanelError(endpoint, 'Remnawave user does not match the reserved account.', false);
    }
    return { id: account.id, subscriptionUrl: account.subscriptionUrl };
  }

  private async request(endpoint: PanelEndpoint, body?: object, timeoutMs = 8_000): Promise<Response> {
    try {
      return await this.fetcher(new URL(endpoint.path, this.baseUrl), {
        method: endpoint.method,
        headers: {
          Authorization: `Bearer ${this.token}`,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new PanelError(endpoint, 'Unable to reach Remnawave.', true);
    }
  }

  private async json(endpoint: PanelEndpoint, response: Response): Promise<unknown> {
    try {
      return await response.json();
    } catch {
      throw new PanelError(endpoint, 'Unable to read the Remnawave response.', true);
    }
  }

  private async errorCode(endpoint: PanelEndpoint, response: Response): Promise<unknown> {
    const body = await this.json(endpoint, response);
    return body && typeof body === 'object' && 'errorCode' in body ? body.errorCode : undefined;
  }

  private httpError(endpoint: PanelEndpoint, status: number): PanelError {
    return new PanelError(
      endpoint,
      `Remnawave returned HTTP ${status}.`,
      status === 408 || status === 429 || status >= 500,
      status,
    );
  }
}
