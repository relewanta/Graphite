export interface HealthResponse {
  status: 'ok' | 'unavailable';
}

export type TrialStatus =
  | { status: 'available' | 'pending' | 'failed' }
  | { status: 'issued'; expiresAt: string; subscriptionUrl: string }
  | { status: 'expired'; expiresAt: string };

export type AccessStatus = (TrialStatus & { paid?: boolean }) | { status: 'updating' };

export interface BillingOrder {
  id: string;
  state: 'CREATING' | 'WAITING' | 'CLOSING' | 'UNKNOWN' | 'CLOSED' | 'PAID' | 'REVIEW';
  amountKopecks: number;
  url: string | null;
  deadline: string | null;
  canCancel: boolean;
  transactionPending: boolean;
}

export interface MiniappStatus {
  access: AccessStatus;
  billing: { priceKopecks: number; order: BillingOrder | null } | null;
}
