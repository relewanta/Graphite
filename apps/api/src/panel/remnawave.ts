import contract from '@remnawave/backend-contract';
import type { ClaimedTrial } from './panel-tasks.js';

const { CreateUserCommand, GetUserByUsernameCommand } = contract;
const DEVICE_LIMIT = 3;
const TRAFFIC_LIMIT_BYTES = 0;

export interface PanelAccount {
  id: number;
  subscriptionUrl: string;
}

export interface TrialPanel {
  findTrial(trial: ClaimedTrial): Promise<PanelAccount | null>;
  createTrial(trial: ClaimedTrial): Promise<PanelAccount>;
}

export class PanelError extends Error {
  constructor(message: string, readonly retryable: boolean) {
    super(message);
  }
}

export class RemnawaveClient implements TrialPanel {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  async findTrial(trial: ClaimedTrial): Promise<PanelAccount | null> {
    const response = await this.request(GetUserByUsernameCommand.url(trial.username));
    if (response.status === 404 && await this.errorCode(response) === 'A025') {
      return null;
    }
    if (response.status !== 200) {
      throw this.httpError(response.status);
    }
    const result = GetUserByUsernameCommand.ResponseSchema.safeParse(await this.json(response));
    if (!result.success) {
      throw new PanelError('Unexpected Remnawave lookup response.', true);
    }
    return this.checkAccount(result.data.response, trial);
  }

  async createTrial(trial: ClaimedTrial): Promise<PanelAccount> {
    const body = {
      username: trial.username,
      status: 'ACTIVE',
      expireAt: trial.expiresAt.toISOString(),
      telegramId: Number(trial.telegramId),
      trafficLimitBytes: TRAFFIC_LIMIT_BYTES,
      trafficLimitStrategy: 'NO_RESET',
      hwidDeviceLimit: DEVICE_LIMIT,
      activeInternalSquads: [trial.mainSquadUuid],
    };
    if (!CreateUserCommand.RequestBodySchema.safeParse(body).success) {
      throw new PanelError('Invalid Remnawave trial payload.', false);
    }
    // The contract appends an empty route segment for the collection endpoint.
    const response = await this.request(CreateUserCommand.url.replace(/\/$/, ''), body);
    if (response.status === 400 && await this.errorCode(response) === 'A019') {
      throw new PanelError('Remnawave username already exists. Reconciliation required.', true);
    }
    if (response.status !== 201) {
      throw this.httpError(response.status);
    }
    const result = CreateUserCommand.ResponseSchema.safeParse(await this.json(response));
    if (!result.success) {
      throw new PanelError('Unexpected Remnawave creation response.', true);
    }
    return this.checkAccount(result.data.response, trial);
  }

  private checkAccount(
    account: ReturnType<typeof CreateUserCommand.ResponseSchema.parse>['response'],
    trial: ClaimedTrial,
  ): PanelAccount {
    const url = URL.parse(account.subscriptionUrl);
    if (
      account.username !== trial.username || account.telegramId !== Number(trial.telegramId) ||
      account.status !== 'ACTIVE' || account.expireAt.getTime() !== trial.expiresAt.getTime() ||
      account.hwidDeviceLimit !== DEVICE_LIMIT || account.trafficLimitBytes !== TRAFFIC_LIMIT_BYTES ||
      account.trafficLimitStrategy !== 'NO_RESET' ||
      account.activeInternalSquads.length !== 1 ||
      account.activeInternalSquads[0].uuid.toLowerCase() !== trial.mainSquadUuid ||
      !Number.isSafeInteger(account.id) || account.id <= 0 ||
      !url || url.protocol !== 'https:' || !url.hostname || url.username || url.password
    ) {
      throw new PanelError('Remnawave user does not match the reserved trial.', false);
    }
    return { id: account.id, subscriptionUrl: account.subscriptionUrl };
  }

  private async request(path: string, body?: object): Promise<Response> {
    try {
      return await this.fetcher(new URL(path, this.baseUrl), {
        method: body ? 'POST' : 'GET',
        headers: {
          Authorization: `Bearer ${this.token}`,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'manual',
        signal: AbortSignal.timeout(8_000),
      });
    } catch {
      throw new PanelError('Unable to reach Remnawave.', true);
    }
  }

  private async json(response: Response): Promise<unknown> {
    try {
      return await response.json();
    } catch {
      throw new PanelError('Unable to read the Remnawave response.', true);
    }
  }

  private async errorCode(response: Response): Promise<unknown> {
    const body = await this.json(response);
    return body && typeof body === 'object' && 'errorCode' in body ? body.errorCode : undefined;
  }

  private httpError(status: number): PanelError {
    return new PanelError(`Remnawave returned HTTP ${status}.`, status === 408 || status === 429 || status >= 500);
  }
}
