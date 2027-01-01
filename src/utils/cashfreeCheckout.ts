/**
 * Client-side Cashfree Web Checkout helper (Production-only).
 *
 * Security boundaries:
 * - Initializes Cashfree Web Checkout SDK exclusively in 'production' mode.
 * - Rejects non-production environments fail-closed.
 * - Never holds or references any Cashfree secret key.
 * - Never sends or overrides payment amount/currency/discount from the frontend.
 * - Never treats browser checkout callbacks or redirect query params as proof of payment;
 *   every outcome is independently verified against the backend `/api/payments/cashfree/verify` endpoint.
 */

import type { CashfreeCheckoutResult, CashfreeInstance } from '@cashfreepayments/cashfree-js';
import type { AccountDashboardPayload, UserLicenseSummary } from '../types/account';

export type CashfreeEnvironment = 'production';

export const CASHFREE_CHECKOUT_MODE: CashfreeEnvironment = 'production';
export const EXPECTED_LIFETIME_AMOUNT_INR = 299;
export const EXPECTED_CURRENCY = 'INR' as const;

const ORDER_ID_REGEX = /^zoya_ord_[a-zA-Z0-9_-]{4,40}$/;
const INDIAN_MOBILE_REGEX = /^[6-9]\d{9}$/;

export type SafePaymentOrderStatus =
  | 'PENDING'
  | 'FULFILLED'
  | 'FAILED'
  | 'EXPIRED'
  | 'AMOUNT_MISMATCH'
  | 'DUPLICATE_PAYMENT'
  | 'REFUNDED';

export interface SafePaymentOrderView {
  orderId: string;
  amount: number;
  currency: 'INR';
  environment: CashfreeEnvironment;
  status: SafePaymentOrderStatus;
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

export interface CreateOrderClientResult {
  ok: true;
  order: SafePaymentOrderView;
}

export interface PaymentApiErrorResult {
  ok: false;
  status: number;
  code: string;
  error: string;
  order?: SafePaymentOrderView;
  duplicate?: boolean;
}

export interface VerifyOrderClientResult {
  ok: true;
  order: SafePaymentOrderView;
  verifiedWithCashfree?: boolean;
  duplicate?: boolean;
}

export function normalizeIndianMobileInput(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/[\s\-()]/g, '');
  let normalized = cleaned;
  if (normalized.startsWith('+91')) {
    normalized = normalized.slice(3);
  } else if (normalized.startsWith('91') && normalized.length === 12) {
    normalized = normalized.slice(2);
  } else if (normalized.startsWith('0') && normalized.length === 11) {
    normalized = normalized.slice(1);
  }
  return INDIAN_MOBILE_REGEX.test(normalized) ? normalized : null;
}

export function isSafePaymentOrderId(raw: unknown): raw is string {
  return typeof raw === 'string' && ORDER_ID_REGEX.test(raw.trim());
}

export function extractVerifiedOrderIdFromSearch(search: string): string | null {
  if (!search) return null;
  try {
    const params = new URLSearchParams(search);
    const candidate = params.get('order_id')?.trim() || '';
    return isSafePaymentOrderId(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

export function isValidCashfreeEnvironment(raw: unknown): raw is CashfreeEnvironment {
  return raw === 'production';
}

export function isValidCashfreeOrderPayload(
  order: unknown,
  options?: { requireSessionId?: boolean }
): order is SafePaymentOrderView {
  if (!order || typeof order !== 'object') return false;
  const candidate = order as Partial<SafePaymentOrderView>;
  if (!isSafePaymentOrderId(candidate.orderId)) return false;
  if (!isValidCashfreeEnvironment(candidate.environment)) return false;
  if (candidate.amount !== EXPECTED_LIFETIME_AMOUNT_INR) return false;
  if (candidate.currency !== EXPECTED_CURRENCY) return false;
  if (
    options?.requireSessionId &&
    (typeof candidate.paymentSessionId !== 'string' || !candidate.paymentSessionId.trim())
  ) {
    return false;
  }
  return true;
}

/**
 * Strictly validates that the backend license summary represents an active or unactivated
 * (non-revoked) Zoya Lifetime License. Revoked or missing licenses are never treated as owned.
 */
export function hasValidLifetimeLicenseOwnership(
  summary: UserLicenseSummary | null | undefined
): boolean {
  if (!summary || !summary.hasLicense || !summary.license) return false;
  if (summary.license.licenseType !== 'Lifetime') return false;
  const summaryValid = summary.status === 'active' || summary.status === 'unactivated';
  const licenseValid =
    summary.license.status === 'active' || summary.license.status === 'unactivated';
  return summaryValid && licenseValid;
}

export interface LicenseOwnershipCheckResult {
  ok: true;
  ownsValidLifetimeLicense: boolean;
  licenseSummary: UserLicenseSummary;
}

export interface LicenseOwnershipCheckError {
  ok: false;
  status: number;
  code: string;
  error: string;
}

/**
 * Queries the existing authenticated backend dashboard endpoint (`GET /api/account/dashboard`)
 * using the server-verified HttpOnly Google session cookie. Never reads localStorage or email inputs.
 */
export async function fetchAccountLicenseOwnership(
  fetchFn: typeof fetch = (...args) => fetch(...args)
): Promise<LicenseOwnershipCheckResult | LicenseOwnershipCheckError> {
  let response: Response;
  try {
    response = await fetchFn('/api/account/dashboard', {
      method: 'GET',
      credentials: 'include',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });
  } catch {
    return {
      ok: false,
      status: 0,
      code: 'NETWORK_ERROR',
      error: 'Unable to check existing license ownership right now.',
    };
  }

  const data = (await response.json().catch(() => ({}))) as Partial<AccountDashboardPayload> & {
    code?: string;
    error?: string;
  };

  if (!response.ok || !data.success || !data.licenseSummary) {
    return {
      ok: false,
      status: response.status,
      code:
        typeof data.code === 'string' && data.code
          ? data.code
          : response.status === 401
            ? 'AUTH_REQUIRED'
            : 'OWNERSHIP_CHECK_FAILED',
      error:
        typeof data.error === 'string' && data.error.trim()
          ? data.error.trim()
          : 'Could not verify existing license ownership.',
    };
  }

  return {
    ok: true,
    ownsValidLifetimeLicense: hasValidLifetimeLicenseOwnership(data.licenseSummary),
    licenseSummary: data.licenseSummary,
  };
}

export async function createCashfreeOrder(
  customerPhone: string,
  fetchFn: typeof fetch = (...args) => fetch(...args)
): Promise<CreateOrderClientResult | PaymentApiErrorResult> {
  const normalizedPhone = normalizeIndianMobileInput(customerPhone);
  if (!normalizedPhone) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_CUSTOMER_PHONE',
      error: 'Please enter a valid 10-digit Indian mobile number.',
    };
  }

  let response: Response;
  try {
    // Only send customerPhone — amount (₹299) and currency (INR) are strictly server-locked.
    response = await fetchFn('/api/payments/cashfree/orders', {
      method: 'POST',
      credentials: 'include',
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ customerPhone: normalizedPhone }),
    });
  } catch {
    return {
      ok: false,
      status: 0,
      code: 'NETWORK_ERROR',
      error: 'Could not reach the Zoya payment server. Please check your connection and try again.',
    };
  }

  const data = (await response.json().catch(() => ({}))) as {
    success?: boolean;
    order?: unknown;
    code?: string;
    error?: string;
  };

  if (!response.ok || !data.success) {
    return {
      ok: false,
      status: response.status,
      code: typeof data.code === 'string' && data.code ? data.code : 'ORDER_CREATE_FAILED',
      error:
        typeof data.error === 'string' && data.error.trim()
          ? data.error.trim()
          : 'Unable to initiate checkout right now. Please try again.',
    };
  }

  if (!isValidCashfreeOrderPayload(data.order, { requireSessionId: true })) {
    return {
      ok: false,
      status: 502,
      code: 'INVALID_ORDER_RESPONSE',
      error: 'Received an unexpected payment order response from the server.',
    };
  }

  return {
    ok: true,
    order: data.order,
  };
}

export async function verifyCashfreeOrderWithBackend(
  orderId: string,
  fetchFn: typeof fetch = (...args) => fetch(...args)
): Promise<VerifyOrderClientResult | PaymentApiErrorResult> {
  const cleanOrderId = typeof orderId === 'string' ? orderId.trim() : '';
  if (!isSafePaymentOrderId(cleanOrderId)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_ORDER_ID',
      error: 'Invalid payment order reference.',
    };
  }

  let response: Response;
  try {
    response = await fetchFn('/api/payments/cashfree/verify', {
      method: 'POST',
      credentials: 'include',
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ orderId: cleanOrderId }),
    });
  } catch {
    return {
      ok: false,
      status: 0,
      code: 'NETWORK_ERROR',
      error: 'Unable to verify payment status right now. Please check your connection and try again.',
    };
  }

  const data = (await response.json().catch(() => ({}))) as {
    success?: boolean;
    order?: unknown;
    verifiedWithCashfree?: boolean;
    duplicate?: boolean;
    code?: string;
    error?: string;
  };

  if (!response.ok || !data.success) {
    return {
      ok: false,
      status: response.status,
      code: typeof data.code === 'string' && data.code ? data.code : 'VERIFY_FAILED',
      error:
        typeof data.error === 'string' && data.error.trim()
          ? data.error.trim()
          : 'Could not verify payment status with the server.',
      order: isValidCashfreeOrderPayload(data.order) ? data.order : undefined,
      duplicate: Boolean(data.duplicate),
    };
  }

  if (!isValidCashfreeOrderPayload(data.order)) {
    return {
      ok: false,
      status: 502,
      code: 'INVALID_ORDER_RESPONSE',
      error: 'Received an unexpected verification response from the server.',
    };
  }

  return {
    ok: true,
    order: data.order,
    verifiedWithCashfree: Boolean(data.verifiedWithCashfree),
    duplicate: Boolean(data.duplicate),
  };
}

export async function fetchCashfreeOrderStatus(
  orderId: string,
  fetchFn: typeof fetch = (...args) => fetch(...args)
): Promise<VerifyOrderClientResult | PaymentApiErrorResult> {
  const cleanOrderId = typeof orderId === 'string' ? orderId.trim() : '';
  if (!isSafePaymentOrderId(cleanOrderId)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_ORDER_ID',
      error: 'Invalid payment order reference.',
    };
  }

  let response: Response;
  try {
    response = await fetchFn(
      `/api/payments/cashfree/orders/${encodeURIComponent(cleanOrderId)}/status`,
      {
        method: 'GET',
        credentials: 'include',
        cache: 'no-store',
        headers: { Accept: 'application/json' },
      }
    );
  } catch {
    return {
      ok: false,
      status: 0,
      code: 'NETWORK_ERROR',
      error: 'Unable to check payment status right now. Please try again.',
    };
  }

  const data = (await response.json().catch(() => ({}))) as {
    success?: boolean;
    order?: unknown;
    verifiedWithCashfree?: boolean;
    duplicate?: boolean;
    code?: string;
    error?: string;
  };

  if (!response.ok || !data.success) {
    return {
      ok: false,
      status: response.status,
      code: typeof data.code === 'string' && data.code ? data.code : 'STATUS_CHECK_FAILED',
      error:
        typeof data.error === 'string' && data.error.trim()
          ? data.error.trim()
          : 'Could not retrieve payment status.',
      order: isValidCashfreeOrderPayload(data.order) ? data.order : undefined,
      duplicate: Boolean(data.duplicate),
    };
  }

  if (!isValidCashfreeOrderPayload(data.order)) {
    return {
      ok: false,
      status: 502,
      code: 'INVALID_ORDER_RESPONSE',
      error: 'Received an unexpected payment status response.',
    };
  }

  return {
    ok: true,
    order: data.order,
    verifiedWithCashfree: Boolean(data.verifiedWithCashfree),
    duplicate: Boolean(data.duplicate),
  };
}

let cachedProductionSdkPromise: Promise<CashfreeInstance> | null = null;

export function resolveCashfreeSdkCacheSize(): number {
  return cachedProductionSdkPromise ? 1 : 0;
}

export function clearCashfreeSdkCache(): void {
  cachedProductionSdkPromise = null;
}

export async function loadCashfreeSdk(
  mode: CashfreeEnvironment = CASHFREE_CHECKOUT_MODE,
  loaderOverride?: (options: { mode: CashfreeEnvironment }) => Promise<CashfreeInstance | null>
): Promise<CashfreeInstance> {
  if (!isValidCashfreeEnvironment(mode)) {
    throw new Error('Only Cashfree production checkout mode is supported.');
  }

  if (!loaderOverride && cachedProductionSdkPromise) {
    return cachedProductionSdkPromise;
  }

  const initPromise = (async () => {
    const loadFn =
      loaderOverride ?? (await import('@cashfreepayments/cashfree-js')).load;
    const instance = await loadFn({ mode: CASHFREE_CHECKOUT_MODE });
    if (!instance || typeof instance.checkout !== 'function') {
      throw new Error('Cashfree Web Checkout SDK failed to initialize.');
    }
    return instance;
  })().catch((err) => {
    if (!loaderOverride) {
      cachedProductionSdkPromise = null;
    }
    throw err;
  });

  if (!loaderOverride) {
    cachedProductionSdkPromise = initPromise;
  }
  return initPromise;
}

export async function launchCashfreeCheckout(
  paymentSessionId: string,
  mode: CashfreeEnvironment = CASHFREE_CHECKOUT_MODE
): Promise<CashfreeCheckoutResult> {
  const cleanSessionId = typeof paymentSessionId === 'string' ? paymentSessionId.trim() : '';
  if (!cleanSessionId) {
    throw new Error('Missing Cashfree payment session ID.');
  }
  if (!isValidCashfreeEnvironment(mode)) {
    throw new Error('Only Cashfree production checkout mode is supported.');
  }
  const cashfree = await loadCashfreeSdk(CASHFREE_CHECKOUT_MODE);
  return cashfree.checkout({
    paymentSessionId: cleanSessionId,
    redirectTarget: '_modal',
  });
}

export type MappedPaymentUiState =
  | {
      kind: 'success';
      title: string;
      message: string;
      terminal: true;
      maskedKey: string | null;
    }
  | {
      kind: 'pending';
      title: string;
      message: string;
      terminal: false;
    }
  | {
      kind: 'already_owned';
      title: string;
      message: string;
      terminal: true;
    }
  | {
      kind: 'error';
      title: string;
      message: string;
      terminal: true;
    };

export function mapVerifiedOrderToUiState(
  order: SafePaymentOrderView,
  options?: { checkoutClosedWithError?: boolean }
): MappedPaymentUiState {
  if (order.status === 'FULFILLED') {
    return {
      kind: 'success',
      title: 'Payment Verified',
      message: order.maskedKey
        ? `Your Zoya Lifetime License (${order.maskedKey}) is issued and ready in your Account Dashboard.`
        : 'Your Zoya Lifetime License has been issued and is ready in your Account Dashboard.',
      terminal: true,
      maskedKey: order.maskedKey,
    };
  }

  if (order.status === 'PENDING') {
    return {
      kind: 'pending',
      title: options?.checkoutClosedWithError ? 'Payment Not Completed' : 'Verification Pending',
      message: options?.checkoutClosedWithError
        ? 'Checkout was closed before payment was confirmed. No license has been issued. You can retry payment or check status if you completed it.'
        : 'Your payment is still awaiting confirmation from Cashfree. Tap Check Status again shortly.',
      terminal: false,
    };
  }

  if (order.status === 'DUPLICATE_PAYMENT') {
    return {
      kind: 'already_owned',
      title: 'Already Purchased',
      message:
        'Your Google account already has a fulfilled Zoya Lifetime License. Open your Account Dashboard to view it.',
      terminal: true,
    };
  }

  if (order.status === 'REFUNDED') {
    return {
      kind: 'error',
      title: 'Payment Refunded',
      message:
        'This payment has been refunded and is flagged for review. No active license can be fulfilled from it.',
      terminal: true,
    };
  }

  if (order.status === 'AMOUNT_MISMATCH') {
    return {
      kind: 'error',
      title: 'Payment Verification Failed',
      message:
        'The verified payment amount or currency did not match ₹299 INR. No license has been issued.',
      terminal: true,
    };
  }

  if (order.status === 'EXPIRED') {
    return {
      kind: 'error',
      title: 'Payment Session Expired',
      message: 'This payment session expired before completion. No license was issued. You can try again.',
      terminal: true,
    };
  }

  return {
    kind: 'error',
    title: 'Payment Failed',
    message: 'Payment was not completed. No license has been issued. You can safely try again.',
    terminal: true,
  };
}
