import contract from '@remnawave/backend-contract';
import type { ClaimedTrial } from './panel-tasks.js';

const { CreateUserCommand, ERRORS, GetUserByUsernameCommand, UpdateUserCommand } = contract;
const DEVICE_LIMIT = 3;
const TRAFFIC_LIMIT_BYTES = 0;

export interface PanelAccount {
  id: number;
  subscriptionUrl: string;
}

export interface TrialPanel {
  findTrial(trial: ClaimedTrial): Promise<PanelAccount | null>;
  createTrial(trial: ClaimedTrial): Promise<PanelAccount>;
  provisionPaid?(task: ClaimedTrial, panelUserId: bigint | null): Promise<PanelAccount>;
}

interface PanelEndpoint {
  method: 'GET' | 'POST' | 'PATCH';
  path: string;
}

export class PanelError extends Error {
  constructor(endpoint: PanelEndpoint, message: string, readonly retryable: boolean) {
    super(`${endpoint.method} ${endpoint.path}: ${message}`);
  }
}

export class RemnawaveClient implements TrialPanel {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  async findTrial(trial: ClaimedTrial): Promise<PanelAccount | null> {
    return this.lookup(trial, true);
  }

  private async lookup(trial: ClaimedTrial, matchTerms: boolean): Promise<PanelAccount | null> {
    const endpoint: PanelEndpoint = { method: 'GET', path: GetUserByUsernameCommand.url(trial.username) };
    const response = await this.request(endpoint);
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
    return this.checkAccount(endpoint, result.data.response, trial, matchTerms);
  }

  async createTrial(trial: ClaimedTrial): Promise<PanelAccount> {
    // The contract appends an empty route segment for the collection endpoint.
    const endpoint: PanelEndpoint = { method: 'POST', path: CreateUserCommand.url.replace(/\/$/, '') };
    const body = {
      username: trial.username,
      telegramId: Number(trial.telegramId),
      ...this.accountTerms(trial),
    };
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
    return this.checkAccount(endpoint, result.data.response, trial);
  }

  async provisionPaid(task: ClaimedTrial, panelUserId: bigint | null): Promise<PanelAccount> {
    const existingId = panelUserId === null ? (await this.lookup(task, false))?.id : Number(panelUserId);
    if (existingId === undefined) return this.createTrial(task);

    const endpoint: PanelEndpoint = { method: 'PATCH', path: UpdateUserCommand.url.replace(/\/$/, '') };
    const body = { id: existingId, ...this.accountTerms(task) };
    if (!Number.isSafeInteger(existingId) || !UpdateUserCommand.RequestBodySchema.safeParse(body).success) {
      throw new PanelError(endpoint, 'Invalid Remnawave paid access payload.', false);
    }
    const response = await this.request(endpoint, body);
    if (response.status !== 200) throw this.httpError(endpoint, response.status);
    const result = UpdateUserCommand.ResponseSchema.safeParse(await this.json(endpoint, response));
    if (!result.success || result.data.response.id !== existingId) {
      throw new PanelError(endpoint, 'Unexpected Remnawave update response.', true);
    }
    return this.checkAccount(endpoint, result.data.response, task);
  }

  private accountTerms(task: ClaimedTrial) {
    return {
      status: 'ACTIVE',
      expireAt: task.expiresAt.toISOString(),
      trafficLimitBytes: TRAFFIC_LIMIT_BYTES,
      trafficLimitStrategy: 'NO_RESET',
      hwidDeviceLimit: DEVICE_LIMIT,
      activeInternalSquads: [task.mainSquadUuid],
    };
  }

  private checkAccount(
    endpoint: PanelEndpoint,
    account: ReturnType<typeof CreateUserCommand.ResponseSchema.parse>['response'],
    trial: ClaimedTrial,
    matchTerms = true,
  ): PanelAccount {
    const url = URL.parse(account.subscriptionUrl);
    if (
      account.username !== trial.username || account.telegramId !== Number(trial.telegramId) ||
      (matchTerms && (account.status !== 'ACTIVE' || account.expireAt.getTime() !== trial.expiresAt.getTime() ||
      account.hwidDeviceLimit !== DEVICE_LIMIT || account.trafficLimitBytes !== TRAFFIC_LIMIT_BYTES ||
      account.trafficLimitStrategy !== 'NO_RESET' ||
      account.activeInternalSquads.length !== 1 ||
      account.activeInternalSquads[0].uuid.toLowerCase() !== trial.mainSquadUuid)) ||
      !Number.isSafeInteger(account.id) || account.id <= 0 ||
      !url || url.protocol !== 'https:' || !url.hostname || url.username || url.password
    ) {
      throw new PanelError(endpoint, 'Remnawave user does not match the reserved account.', false);
    }
    return { id: account.id, subscriptionUrl: account.subscriptionUrl };
  }

  private async request(endpoint: PanelEndpoint, body?: object): Promise<Response> {
    try {
      return await this.fetcher(new URL(endpoint.path, this.baseUrl), {
        method: endpoint.method,
        headers: {
          Authorization: `Bearer ${this.token}`,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'manual',
        signal: AbortSignal.timeout(8_000),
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
    );
  }
}
