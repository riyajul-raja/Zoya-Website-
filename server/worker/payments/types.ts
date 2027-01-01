/**
 * Cashfree Payment Gateway types and server-locked constants.
 * Supports both 'sandbox' and 'production' environments with strict isolation.
 */

export type CashfreeEnvironment = 'sandbox' | 'production';

export const CASHFREE_LIFETIME_ORDER_AMOUNT_INR = 299;
export const CASHFREE_ORDER_CURRENCY = 'INR' as const;
export const CASHFREE_SANDBOX_BASE_URL = 'https://sandbox.cashfree.com/pg';
export const CASHFREE_PRODUCTION_BASE_URL = 'https://api.cashfree.com/pg';
export const CASHFREE_DEFAULT_API_VERSION = '2025-01-01';
export const CASHFREE_WEBHOOK_MAX_SKEW_MS = 5 * 60 * 1000; // 5 minutes
export const CASHFREE_ORDER_TTL_MS = 30 * 60 * 1000; // 30 minutes
export const CASHFREE_REQUEST_TIMEOUT_MS = 15_000;

export const PAYMENT_ORDERS_COLLECTION = 'payment_orders';
export const PAYMENT_WEBHOOK_EVENTS_COLLECTION = 'payment_webhook_events';
export const PAYMENT_CLAIMS_COLLECTION = 'payment_claims';
export const PAYMENT_USER_LOCKS_COLLECTION = 'payment_user_locks';

export type PaymentOrderStatus =
  | 'PENDING'
  | 'FULFILLED'
  | 'FAILED'
  | 'EXPIRED'
  | 'AMOUNT_MISMATCH'
  | 'DUPLICATE_PAYMENT'
  | 'REFUNDED';

export type FulfillmentSource = 'webhook' | 'server_verify';

export interface PaymentOrderRecord {
  orderId: string;
  cfOrderId: string | null;
  paymentSessionId: string | null;
  environment: CashfreeEnvironment;
  amount: number;
  currency: 'INR';
  status: PaymentOrderStatus;
  userSub: string;
  customerEmail: string;
  customerName: string;
  customerPhoneLast4: string | null;
  licenseId: string | null;
  maskedKey: string | null;
  cfPaymentId: string | null;
  fulfilledAt: string | null;
  fulfilledBy: FulfillmentSource | null;
  failureReason: string | null;
  mismatchDetails: string | null;
  reviewRequired?: boolean;
  reviewReason?: string | null;
  lastRefundId?: string | null;
  lastRefundStatus?: string | null;
  lastRefundAmount?: number | null;
  lastRefundAt?: string | null;
  disputeStatus?: string | null;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

export interface PaymentClaimRecord {
  cfPaymentId: string;
  orderId: string;
  licenseId: string;
  userSub: string;
  amount: number;
  currency: 'INR';
  environment: CashfreeEnvironment;
  source: FulfillmentSource;
  createdAt: string;
}

export interface PaymentUserLockRecord {
  userSub: string;
  orderId: string;
  licenseId: string;
  cfPaymentId: string;
  environment: CashfreeEnvironment;
  createdAt: string;
  licenseDeletedAfterRevocation?: boolean;
  licenseDeletedAt?: string;
}

export type PaymentWebhookEventStatus =
  | 'PROCESSED'
  | 'IGNORED'
  | 'AMOUNT_MISMATCH'
  | 'DUPLICATE_PAYMENT'
  | 'FAILED_ORDER'
  | 'REFUND_RECORDED'
  | 'REFUND_REVIEW_REQUIRED'
  | 'DISPUTE_REVIEW_REQUIRED';

export interface PaymentWebhookEventRecord {
  eventDocId: string;
  eventType: string;
  environment?: CashfreeEnvironment;
  orderId: string | null;
  cfPaymentId: string | null;
  cfRefundId?: string | null;
  refundStatus?: string | null;
  refundAmount?: number | null;
  reviewRequired?: boolean;
  webhookTimestamp: string;
  status: PaymentWebhookEventStatus;
  licenseId: string | null;
  processedAt: string;
}

export interface CashfreeApiOrderResponse {
  order_id?: string;
  cf_order_id?: string | number;
  order_amount?: number;
  order_currency?: string;
  order_status?: string;
  payment_session_id?: string;
  order_expiry_time?: string;
  message?: string;
  code?: string;
  type?: string;
}

export interface CashfreeApiPaymentItem {
  cf_payment_id?: string | number;
  order_id?: string;
  payment_status?: string;
  payment_amount?: number;
  payment_currency?: string;
  payment_message?: string | null;
  payment_time?: string;
}

export interface SafePaymentOrderView {
  orderId: string;
  amount: number;
  currency: 'INR';
  environment: CashfreeEnvironment;
  status: PaymentOrderStatus;
  paymentSessionId?: string | null;
  licenseId: string | null;
  maskedKey: string | null;
  cfPaymentId: string | null;
  fulfilledAt: string | null;
  reviewRequired?: boolean;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}
