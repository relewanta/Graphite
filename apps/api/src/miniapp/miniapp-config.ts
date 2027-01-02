export const MINIAPP_CONFIG = Symbol('MINIAPP_CONFIG');

export interface MiniappConfig {
  botToken: string;
  subscriptionOrigin: string;
  mainSquadUuid: string;
  whiteEnabled?: boolean;
}
