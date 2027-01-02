export interface HealthResponse {
  status: 'ok' | 'unavailable';
}

export type TrialStatus =
  | { status: 'available'; deviceLimit: number }
  | { status: 'pending' | 'failed' }
  | { status: 'issued'; expiresAt: string; subscriptionUrl: string }
  | { status: 'expired'; expiresAt: string };

export type AccessStatus = (TrialStatus & { paid?: boolean }) | { status: 'updating' | 'rotating' };

export interface BillingOrder {
  id: string;
  kind: 'SUBSCRIPTION' | 'TRAFFIC_PACKAGE' | 'DEVICE_ADDON';
  state: 'CREATING' | 'WAITING' | 'CLOSING' | 'UNKNOWN' | 'CLOSED' | 'PAID' | 'REVIEW';
  amountKopecks: number;
  trafficBytes?: number;
  url: string | null;
  deadline: string | null;
  canCancel: boolean;
  transactionPending: boolean;
}

export interface BillingResult extends Pick<BillingOrder, 'id' | 'kind' | 'state' | 'amountKopecks' | 'trafficBytes'> {
  paymentConfirmed: boolean;
  fulfillment: 'pending' | 'issued' | 'review' | null;
  expired: boolean;
}

export interface WhiteStatus {
  status: 'unissued' | 'updating' | 'issued';
  revision?: number;
}

export interface WhiteQuota {
  remainingBytes: number;
  limitBytes: number;
}

export interface DeviceStatus {
  limit: number;
  renewalDevices: number;
  offers: { quantity: number; amountKopecks: number; renewalKopecks: number }[];
  nextLimit: number;
  canReduce: boolean;
  requestedLimit: number | null;
  scheduled: { limit: number; startsAt: string } | null;
  updating: boolean;
}

export interface ProfileHistory {
  payments: (BillingResult & { createdAt: string; refund: 'partial' | 'chargeback' | null })[];
  reminders: { days: number; expiresAt: string; sentAt: string | null }[];
}

export interface MiniappStatus {
  onboardingDone?: boolean;
  access: AccessStatus;
  white?: WhiteStatus & { packages: { bytes: number; priceKopecks: number }[]; canBuy: boolean };
  billing: { priceKopecks: number; order: BillingOrder | null; result: BillingResult | null; devices?: DeviceStatus } | null;
}
