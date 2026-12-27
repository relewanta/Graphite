export interface HealthResponse {
  status: 'ok' | 'unavailable';
}

export type TrialStatus =
  | { status: 'available' | 'pending' | 'failed' }
  | { status: 'issued'; expiresAt: string; subscriptionUrl: string }
  | { status: 'expired'; expiresAt: string };
