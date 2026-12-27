export const MINIAPP_CONFIG = Symbol('MINIAPP_CONFIG');

export interface MiniappConfig {
  botToken: string;
  mainSquadUuid: string;
  whiteEnabled?: boolean;
}
