/**
 * Cashfree Payment Gateway domain service (Production-only).
 *
 * Guarantees:
 * - Server-locked ₹299 INR Lifetime License price (rejects tampered client values).
 * - Mandatory verified Google OAuth user identity on order creation & verification.
 * - Official Cashfree webhook HMAC-SHA256 Base64 signature verification via raw body.
 * - Server-side Cashfree API verification (never trusts browser redirect as payment proof).
 * - Atomic Firestore transaction-based idempotent license issuance across isolates:
 *   enforces uniqueness via `payment_orders`, `payment_claims/{cfPaymentId}`,
 *   `payment_user_locks/{userSub}`, and `payment_webhook_events/{eventDocId}`
 *   with `{ exists: false }` preconditions.
 * - Strict production environment enforcement: legacy non-production orders are rejected fail-closed.
 * - Non-destructive refund/chargeback recording with immutable license audit log and admin review flags.
 */

import { sha256Hex } from '../auth/crypto';
import type { ZoyaUserRecord } from '../auth/userAuth';
import type { WorkerFirestoreAdapter } from '../firestore/adapter';
import type { FetchLike } from '../firestore/auth';
import { prepareNewLifetimeLicenseRecord } from '../licenses/adminService';
import { randomHexBytes, getLicenseEncryptionSecret } from '../licenses/crypto';
import {
  assertFirestoreReady,
  getUserOwnedLicenseSummary,
  sanitizeText,
  type LicenseAuditEntry,
  type LicenseRecord,
} from '../licenses/service';
import type { WorkerEnv } from '../types';
import {
  CashfreeApiError,
  CashfreeConfigError,
  createCashfreeOrder,
  fetchCashfreeOrder,
  fetchCashfreeOrderPayments,
  getCashfreeConfig,
  verifyCashfreeWebhookSignature,
} from './cashfreeClient';
import {
  CASHFREE_LIFETIME_ORDER_AMOUNT_INR,
  CASHFREE_ORDER_CURRENCY,
  CASHFREE_ORDER_TTL_MS,
  PAYMENT_CLAIMS_COLLECTION,
  PAYMENT_ORDERS_COLLECTION,
  PAYMENT_USER_LOCKS_COLLECTION,
  PAYMENT_WEBHOOK_EVENTS_COLLECTION,
  type CashfreeApiPaymentItem,
  type CashfreeEnvironment,
  type FulfillmentSource,
  type PaymentClaimRecord,
  type PaymentOrderRecord,
  type PaymentUserLockRecord,
  type PaymentWebhookEventRecord,
  type PaymentWebhookEventStatus,
  type SafePaymentOrderView,
} from './types';

export interface WorkerPaymentServiceDeps {
  firestore: WorkerFirestoreAdapter | null;
  env: Partial<WorkerEnv>;
  fetchFn?: FetchLike;
  nowMsFn?: () => number;
  customKeyGenerator?: () => string;
}

const ORDER_ID_REGEX = /^zoya_ord_[a-zA-Z0-9_-]{4,40}$/;
const INDIAN_MOBILE_REGEX = /^[6-9]\d{9}$/;
const SAFE_PAYMENT_ID_REGEX = /^[a-zA-Z0-9_-]{1,80}$/;

function isExactLifetimeAmount(value: unknown): boolean {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return false;
  }
  return Math.abs(value - CASHFREE_LIFETIME_ORDER_AMOUNT_INR) < 0.0001;
}

function isInrCurrency(value: unknown): boolean {
  return typeof value === 'string' && value.trim().toUpperCase() === CASHFREE_ORDER_CURRENCY;
}

export function isValidPaymentOrderId(orderId: unknown): orderId is string {
  return typeof orderId === 'string' && ORDER_ID_REGEX.test(orderId.trim());
}

export function normalizeCustomerPhone(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const digitsOnly = raw.replace(/[\s\-()]/g, '');
  let normalized = digitsOnly;
  if (normalized.startsWith('+91')) {
    normalized = normalized.slice(3);
  } else if (normalized.startsWith('91') && normalized.length === 12) {
    normalized = normalized.slice(2);
  } else if (normalized.startsWith('0') && normalized.length === 11) {
    normalized = normalized.slice(1);
  }
  return INDIAN_MOBILE_REGEX.test(normalized) ? normalized : null;
}

function sanitizeCustomerId(googleSub: string): string {
  const cleaned = googleSub.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 36);
  return `zoya_${cleaned || 'user'}`;
}

function sanitizeCfPaymentId(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const str = String(raw).trim();
  return SAFE_PAYMENT_ID_REGEX.test(str) ? str : null;
}

function parsePaymentTimeMs(raw: unknown): number | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const parsed = Date.parse(raw.trim());
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Deterministically selects the authoritative SUCCESS payment from Cashfree's payments list.
 * - Ignores non-SUCCESS attempts and entries without a valid sanitized cf_payment_id.
 * - If any SUCCESS payment has a mismatched amount/currency, returns it so fulfillment fails
 *   closed and records AMOUNT_MISMATCH rather than silently accepting another entry.
 * - Among valid ₹299 INR SUCCESS payments, sorts by (payment_time ASC, cf_payment_id ASC)
 *   so the earliest valid payment is always chosen regardless of API response order.
 */
function selectDeterministicSuccessfulPayment(cfPayments: CashfreeApiPaymentItem[]): {
  payment: CashfreeApiPaymentItem | null;
  cfPaymentId: string | null;
} {
  const candidates: Array<{
    payment: CashfreeApiPaymentItem;
    cfPaymentId: string;
    paymentTimeMs: number | null;
    amountValid: boolean;
  }> = [];

  for (const item of cfPayments) {
    if (!item) continue;
    const status = String(item.payment_status || '').trim().toUpperCase();
    if (status !== 'SUCCESS') continue;
    const cfPaymentId = sanitizeCfPaymentId(item.cf_payment_id);
    if (!cfPaymentId) continue;

    candidates.push({
      payment: item,
      cfPaymentId,
      paymentTimeMs: parsePaymentTimeMs(item.payment_time),
      amountValid:
        isExactLifetimeAmount(item.payment_amount) && isInrCurrency(item.payment_currency),
    });
  }

  if (candidates.length === 0) {
    return { payment: null, cfPaymentId: null };
  }

  const sortDeterministic = (a: (typeof candidates)[number], b: (typeof candidates)[number]) => {
    if (a.paymentTimeMs !== null && b.paymentTimeMs !== null && a.paymentTimeMs !== b.paymentTimeMs) {
      return a.paymentTimeMs - b.paymentTimeMs;
    }
    if (a.paymentTimeMs !== null && b.paymentTimeMs === null) return -1;
    if (a.paymentTimeMs === null && b.paymentTimeMs !== null) return 1;
    if (a.cfPaymentId < b.cfPaymentId) return -1;
    if (a.cfPaymentId > b.cfPaymentId) return 1;
    return 0;
  };

  const mismatched = candidates.filter((c) => !c.amountValid).sort(sortDeterministic);
  if (mismatched.length > 0) {
    return { payment: mismatched[0].payment, cfPaymentId: mismatched[0].cfPaymentId };
  }

  candidates.sort(sortDeterministic);
  return { payment: candidates[0].payment, cfPaymentId: candidates[0].cfPaymentId };
}

export function toSafePaymentOrderView(
  order: PaymentOrderRecord,
  options?: { includeSessionId?: boolean }
): SafePaymentOrderView {
  return {
    orderId: order.orderId,
    amount: order.amount,
    currency: order.currency,
    environment: order.environment,
    status: order.status,
    ...(options?.includeSessionId ? { paymentSessionId: order.paymentSessionId } : {}),
    licenseId: order.licenseId,
    maskedKey: order.maskedKey,
    cfPaymentId: order.cfPaymentId,
    fulfilledAt: order.fulfilledAt,
    ...(order.reviewRequired ? { reviewRequired: true } : {}),
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
    expiresAt: order.expiresAt,
  };
}

/**
 * Explicitly rejects client attempts to override server-locked pricing or currency fields.
 * Even when valid values are sent, the backend always uses its own server constants.
 */
function detectClientAmountTampering(body: Record<string, unknown>): string | null {
  const amountKeys = [
    'amount',
    'orderAmount',
    'order_amount',
    'price',
    'total',
    'payableAmount',
    'payable_amount',
  ];
  for (const key of amountKeys) {
    if (key in body && body[key] !== undefined) {
      if (!isExactLifetimeAmount(body[key])) {
        return `Client-supplied "${key}" does not match the fixed ₹${CASHFREE_LIFETIME_ORDER_AMOUNT_INR} INR Lifetime License price.`;
      }
    }
  }

  const currencyKeys = ['currency', 'orderCurrency', 'order_currency'];
  for (const key of currencyKeys) {
    if (key in body && body[key] !== undefined) {
      if (!isInrCurrency(body[key])) {
        return `Client-supplied "${key}" must be ${CASHFREE_ORDER_CURRENCY}.`;
      }
    }
  }

  if ('discount' in body && body.discount !== undefined && body.discount !== 0) {
    return 'Client-supplied discount overrides are not permitted.';
  }

  return null;
}

function buildPublicSiteOrigin(env: Partial<WorkerEnv>): string {
  return String(env.PUBLIC_SITE_URL || 'https://zoya.voicehq.workers.dev').replace(/\/+$/, '');
}

function isStoragePreconditionError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || '');
  return (
    msg.includes('ALREADY_EXISTS') ||
    msg.includes('FAILED_PRECONDITION') ||
    msg.includes('HTTP 409') ||
    msg.includes('precondition')
  );
}

/**
 * Determines whether an existing `payment_user_locks/{userSub}` record still represents
 * active Lifetime License ownership.
 * - Explicitly deleted revoked license (`licenseDeletedAfterRevocation === true`) -> false
 * - Existing license document with `status === 'revoked'` -> false
 * - Existing license document with `active`/`unactivated` -> true
 * - Missing license document without deletion marker -> true (fail closed)
 */
function isUserLockActiveOwnership(
  lockData: Record<string, any> | undefined,
  licenseSnap: { exists: boolean; data: Record<string, any> | undefined } | null
): boolean {
  if (!lockData) return false;
  if (lockData.licenseDeletedAfterRevocation === true) {
    return false;
  }
  const lockedLicenseId =
    typeof lockData.licenseId === 'string' ? lockData.licenseId.trim() : '';
  if (!lockedLicenseId) {
    return true;
  }
  if (!licenseSnap || !licenseSnap.exists || !licenseSnap.data) {
    return true;
  }
  return String(licenseSnap.data.status || '').trim().toLowerCase() !== 'revoked';
}

export interface CreateOrderResult {
  success: boolean;
  status: number;
  code?: string;
  error?: string;
  order?: SafePaymentOrderView;
}

export async function createPaymentOrder(
  body: Record<string, unknown>,
  user: ZoyaUserRecord,
  deps: WorkerPaymentServiceDeps
): Promise<CreateOrderResult> {
  if (!user || !user.googleSub || !user.emailVerified || !user.email) {
    return {
      success: false,
      status: 401,
      code: 'AUTH_REQUIRED',
      error: 'A verified Google account session is required to create a payment order.',
    };
  }

  // Resolve and validate production Cashfree config
  let cfConfig;
  try {
    cfConfig = getCashfreeConfig(deps.env);
  } catch (err) {
    if (err instanceof CashfreeConfigError) {
      return { success: false, status: err.status, code: err.code, error: err.message };
    }
    throw err;
  }

  // Fail closed BEFORE charging if license encryption secret is unavailable
  try {
    getLicenseEncryptionSecret(deps.env);
  } catch {
    return {
      success: false,
      status: 503,
      code: 'ENCRYPTION_NOT_CONFIGURED',
      error: 'License issuance encryption is not configured on the server.',
    };
  }

  const tamperingError = detectClientAmountTampering(body || {});
  if (tamperingError) {
    return {
      success: false,
      status: 400,
      code: 'AMOUNT_TAMPERING_DETECTED',
      error: tamperingError,
    };
  }

  const customerPhone = normalizeCustomerPhone(
    body?.customerPhone ?? body?.customer_phone ?? body?.phone
  );
  if (!customerPhone) {
    return {
      success: false,
      status: 400,
      code: 'INVALID_CUSTOMER_PHONE',
      error: 'A valid 10-digit Indian mobile number is required to initiate Cashfree checkout.',
    };
  }

  const db = assertFirestoreReady(deps.firestore);
  const nowMs = (deps.nowMsFn ?? (() => Date.now()))();
  const nowIso = new Date(nowMs).toISOString();
  const expiresAtIso = new Date(nowMs + CASHFREE_ORDER_TTL_MS).toISOString();
  const normalizedEmail = user.email.trim().toLowerCase();
  const customerName = sanitizeText(user.name, 100) || normalizedEmail.split('@')[0] || 'Zoya User';

  // Prevent duplicate purchases: check existing owned Lifetime license
  const existingLicenseSummary = await getUserOwnedLicenseSummary(
    {
      googleSub: user.googleSub,
      email: normalizedEmail,
      emailVerified: user.emailVerified,
    },
    {
      firestore: db,
      env: deps.env,
      nowMsFn: deps.nowMsFn,
    }
  );
  if (existingLicenseSummary.hasLicense) {
    return {
      success: false,
      status: 409,
      code: 'LICENSE_ALREADY_OWNED',
      error: 'Your Google account already owns a Zoya Lifetime License.',
    };
  }

  // Prevent duplicate payments: check user purchase lock & fulfilled orders.
  // Revoked licenses (or revoked licenses explicitly deleted by admin) do NOT count as active ownership.
  const userLockSnap = await db.getDocumentById(PAYMENT_USER_LOCKS_COLLECTION, user.googleSub);
  if (userLockSnap.exists && userLockSnap.data) {
    const lockedLicenseId =
      typeof userLockSnap.data.licenseId === 'string' ? userLockSnap.data.licenseId.trim() : '';
    const lockedLicenseSnap =
      lockedLicenseId && userLockSnap.data.licenseDeletedAfterRevocation !== true
        ? await db.getDocumentById('licenses', lockedLicenseId)
        : null;
    if (isUserLockActiveOwnership(userLockSnap.data, lockedLicenseSnap)) {
      return {
        success: false,
        status: 409,
        code: 'LICENSE_ALREADY_PURCHASED',
        error: 'A Lifetime License purchase has already been fulfilled for this Google account.',
      };
    }
  }

  const existingOrders = await db.queryDocumentsEq(
    PAYMENT_ORDERS_COLLECTION,
    'userSub',
    user.googleSub,
    10
  );
  const fulfilledOrders = existingOrders.filter((doc) => doc.data?.status === 'FULFILLED');
  for (const fulfilledDoc of fulfilledOrders) {
    const fulfilledLicenseId =
      typeof fulfilledDoc.data?.licenseId === 'string' ? fulfilledDoc.data.licenseId.trim() : '';
    if (!fulfilledLicenseId) {
      return {
        success: false,
        status: 409,
        code: 'ORDER_ALREADY_FULFILLED',
        error: 'A paid Lifetime License order already exists for this Google account.',
      };
    }
    const licSnap = await db.getDocumentById('licenses', fulfilledLicenseId);
    if (licSnap.exists && licSnap.data) {
      if (String(licSnap.data.status || '').trim().toLowerCase() !== 'revoked') {
        return {
          success: false,
          status: 409,
          code: 'ORDER_ALREADY_FULFILLED',
          error: 'A paid Lifetime License order already exists for this Google account.',
        };
      }
      continue;
    }
    // Missing license document: allow only if the user lock confirms this license was
    // deleted after revocation or replaced by a subsequent purchase after revocation.
    const lockData = userLockSnap.exists ? userLockSnap.data : undefined;
    const isSupersededOrDeletedRevoked = Boolean(
      lockData &&
        (lockData.licenseId !== fulfilledLicenseId ||
          lockData.licenseDeletedAfterRevocation === true)
    );
    if (!isSupersededOrDeletedRevoked) {
      return {
        success: false,
        status: 409,
        code: 'ORDER_ALREADY_FULFILLED',
        error: 'A paid Lifetime License order already exists for this Google account.',
      };
    }
  }

  const orderId = `zoya_ord_${nowMs}_${randomHexBytes(5)}`;
  const siteOrigin = buildPublicSiteOrigin(deps.env);
  const returnUrl = `${siteOrigin}/account?order_id=${encodeURIComponent(orderId)}`;
  const notifyUrl = `${siteOrigin}/api/payments/cashfree/webhook`;

  // Persist write-ahead PENDING order BEFORE calling Cashfree so a subsequent Firestore failure
  // can never leave an untracked orphan payable order at Cashfree.
  const initialOrderRecord: PaymentOrderRecord = {
    orderId,
    cfOrderId: null,
    paymentSessionId: null,
    environment: cfConfig.environment,
    amount: CASHFREE_LIFETIME_ORDER_AMOUNT_INR,
    currency: CASHFREE_ORDER_CURRENCY,
    status: 'PENDING',
    userSub: user.googleSub,
    customerEmail: normalizedEmail,
    customerName,
    customerPhoneLast4: customerPhone.slice(-4),
    licenseId: null,
    maskedKey: null,
    cfPaymentId: null,
    fulfilledAt: null,
    fulfilledBy: null,
    failureReason: null,
    mismatchDetails: null,
    createdAt: nowIso,
    updatedAt: nowIso,
    expiresAt: expiresAtIso,
  };

  await db.setDocumentById(PAYMENT_ORDERS_COLLECTION, orderId, initialOrderRecord, {
    precondition: { exists: false },
  });

  const markReservedOrderFailed = async (reason: string) => {
    const failedIso = new Date((deps.nowMsFn ?? (() => Date.now()))()).toISOString();
    await db
      .runTransaction(async (tx) => {
        const snap = await tx.get(PAYMENT_ORDERS_COLLECTION, orderId);
        if (!snap.exists || !snap.data) return;
        const current = snap.data as PaymentOrderRecord;
        // Never overwrite an order that was already assigned a Cashfree order ID or fulfilled.
        if (current.status !== 'PENDING' || current.cfOrderId || current.licenseId) return;
        tx.set(PAYMENT_ORDERS_COLLECTION, orderId, {
          ...current,
          status: 'FAILED',
          failureReason: sanitizeText(reason, 200) || 'Cashfree order creation failed.',
          updatedAt: failedIso,
        });
      })
      .catch(() => {});
  };

  let cfOrder;
  try {
    cfOrder = await createCashfreeOrder(
      {
        orderId,
        customerId: sanitizeCustomerId(user.googleSub),
        customerName,
        customerEmail: normalizedEmail,
        customerPhone,
        returnUrl,
        notifyUrl,
        orderExpiryIso: expiresAtIso,
      },
      cfConfig,
      deps.fetchFn
    );
  } catch (err) {
    if (err instanceof CashfreeApiError) {
      await markReservedOrderFailed(err.message);
      return { success: false, status: err.status, code: err.code, error: err.message };
    }
    await markReservedOrderFailed('Unexpected error while creating Cashfree payment order.');
    throw err;
  }

  // Strict fail-closed validation of mandatory Cashfree order response fields (no silent defaults)
  const returnedOrderId = typeof cfOrder.order_id === 'string' ? cfOrder.order_id.trim() : '';
  const paymentSessionId =
    typeof cfOrder.payment_session_id === 'string' ? cfOrder.payment_session_id.trim() : '';
  if (
    !returnedOrderId ||
    returnedOrderId !== orderId ||
    !isExactLifetimeAmount(cfOrder.order_amount) ||
    !isInrCurrency(cfOrder.order_currency) ||
    !paymentSessionId
  ) {
    await markReservedOrderFailed('Cashfree returned an invalid or mismatched order payload.');
    return {
      success: false,
      status: 502,
      code: 'CASHFREE_ORDER_RESPONSE_INVALID',
      error: 'Cashfree returned an invalid or mismatched order payload.',
    };
  }

  const cfOrderId = cfOrder.cf_order_id ? String(cfOrder.cf_order_id).trim() || null : null;
  let persistedOrder: PaymentOrderRecord = {
    ...initialOrderRecord,
    cfOrderId,
    paymentSessionId,
  };

  // Safely attach Cashfree session metadata without overwriting concurrent webhook status transitions.
  try {
    persistedOrder = await db.runTransaction(async (tx) => {
      const snap = await tx.get(PAYMENT_ORDERS_COLLECTION, orderId);
      const attachIso = new Date((deps.nowMsFn ?? (() => Date.now()))()).toISOString();
      if (!snap.exists || !snap.data) {
        const recreated: PaymentOrderRecord = {
          ...initialOrderRecord,
          cfOrderId,
          paymentSessionId,
          updatedAt: attachIso,
        };
        tx.set(PAYMENT_ORDERS_COLLECTION, orderId, recreated, {
          precondition: { exists: false },
        });
        return recreated;
      }
      const current = snap.data as PaymentOrderRecord;
      const merged: PaymentOrderRecord = {
        ...current,
        cfOrderId: cfOrderId ?? current.cfOrderId,
        paymentSessionId,
        updatedAt: attachIso,
      };
      tx.set(PAYMENT_ORDERS_COLLECTION, orderId, merged);
      return merged;
    });
  } catch {
    return {
      success: false,
      status: 503,
      code: 'ORDER_PERSISTENCE_FAILED',
      error: 'Unable to finalize payment order persistence. Please retry shortly.',
    };
  }

  return {
    success: true,
    status: 201,
    order: toSafePaymentOrderView(persistedOrder, { includeSessionId: true }),
  };
}

interface FulfillmentResult {
  outcome:
    | 'fulfilled'
    | 'already_fulfilled'
    | 'duplicate_payment'
    | 'duplicate_user_license'
    | 'duplicate_event'
    | 'order_not_found'
    | 'amount_mismatch'
    | 'environment_mismatch';
  order: PaymentOrderRecord | null;
  licenseId: string | null;
  duplicate: boolean;
  error?: string;
}

/**
 * Single atomic Firestore transaction responsible for issuing a Lifetime License
 * after payment is verified via either Cashfree webhook or server-side verification.
 */
async function fulfillVerifiedOrderAtomically(
  params: {
    orderId: string;
    cfPaymentId: string;
    verifiedAmount: number;
    verifiedCurrency: string;
    expectedEnvironment: CashfreeEnvironment;
    source: FulfillmentSource;
    webhookEventDocId?: string;
    webhookEventType?: string;
    webhookTimestamp?: string;
  },
  deps: WorkerPaymentServiceDeps
): Promise<FulfillmentResult> {
  const db = assertFirestoreReady(deps.firestore);
  const nowMsFn = deps.nowMsFn ?? (() => Date.now());

  // Pre-read order to fail fast on missing order or mismatch and gather customer identity for encryption
  const initialSnap = await db.getDocumentById(PAYMENT_ORDERS_COLLECTION, params.orderId);
  if (!initialSnap.exists || !initialSnap.data) {
    return {
      outcome: 'order_not_found',
      order: null,
      licenseId: null,
      duplicate: false,
      error: 'Payment order not found.',
    };
  }

  const initialOrder = initialSnap.data as PaymentOrderRecord;

  if (initialOrder.environment !== params.expectedEnvironment) {
    return {
      outcome: 'environment_mismatch',
      order: initialOrder,
      licenseId: null,
      duplicate: false,
      error: `Cross-environment payment mismatch: order belongs to "${initialOrder.environment}" while server is configured for "${params.expectedEnvironment}".`,
    };
  }

  // Already fulfilled short-circuit (idempotent)
  if (initialOrder.status === 'FULFILLED' && initialOrder.licenseId) {
    if (params.webhookEventDocId) {
      await db
        .setDocumentById(
          PAYMENT_WEBHOOK_EVENTS_COLLECTION,
          params.webhookEventDocId,
          {
            eventDocId: params.webhookEventDocId,
            eventType: params.webhookEventType || 'PAYMENT_SUCCESS_WEBHOOK',
            environment: params.expectedEnvironment,
            orderId: params.orderId,
            cfPaymentId: params.cfPaymentId,
            webhookTimestamp: params.webhookTimestamp || '',
            status: 'PROCESSED',
            licenseId: initialOrder.licenseId,
            processedAt: new Date(nowMsFn()).toISOString(),
          } satisfies PaymentWebhookEventRecord,
          { precondition: { exists: false } }
        )
        .catch(() => {});
    }
    return {
      outcome: 'already_fulfilled',
      order: initialOrder,
      licenseId: initialOrder.licenseId,
      duplicate: true,
    };
  }

  const amountValid =
    isExactLifetimeAmount(initialOrder.amount) &&
    isInrCurrency(initialOrder.currency) &&
    isExactLifetimeAmount(params.verifiedAmount) &&
    isInrCurrency(params.verifiedCurrency);

  if (!amountValid) {
    const nowIso = new Date(nowMsFn()).toISOString();
    const mismatchMsg = `Expected ${CASHFREE_LIFETIME_ORDER_AMOUNT_INR} ${CASHFREE_ORDER_CURRENCY}; received ${String(params.verifiedAmount)} ${String(params.verifiedCurrency)}.`;
    const updated = await db.runTransaction(async (tx) => {
      const snap = await tx.get(PAYMENT_ORDERS_COLLECTION, params.orderId);
      if (!snap.exists || !snap.data) return null;
      const current = snap.data as PaymentOrderRecord;
      if (current.status === 'FULFILLED') return current;
      const next: PaymentOrderRecord = {
        ...current,
        status: 'AMOUNT_MISMATCH',
        cfPaymentId: params.cfPaymentId,
        mismatchDetails: mismatchMsg,
        updatedAt: nowIso,
      };
      tx.set(PAYMENT_ORDERS_COLLECTION, params.orderId, next);
      if (params.webhookEventDocId) {
        tx.set(
          PAYMENT_WEBHOOK_EVENTS_COLLECTION,
          params.webhookEventDocId,
          {
            eventDocId: params.webhookEventDocId,
            eventType: params.webhookEventType || 'PAYMENT_SUCCESS_WEBHOOK',
            environment: params.expectedEnvironment,
            orderId: params.orderId,
            cfPaymentId: params.cfPaymentId,
            webhookTimestamp: params.webhookTimestamp || '',
            status: 'AMOUNT_MISMATCH',
            licenseId: null,
            processedAt: nowIso,
          } satisfies PaymentWebhookEventRecord,
          { precondition: { exists: false } }
        );
      }
      return next;
    });
    return {
      outcome: 'amount_mismatch',
      order: updated,
      licenseId: null,
      duplicate: false,
      error: mismatchMsg,
    };
  }

  // Prepare encrypted license record BEFORE entering transaction (fails closed if secret missing)
  const prepareNowMs = nowMsFn();
  const prepared = await prepareNewLifetimeLicenseRecord(
    {
      customerName: initialOrder.customerName,
      customerEmail: initialOrder.customerEmail,
      userSub: initialOrder.userSub,
      createdBy: {
        email: 'cashfree-production@zoya.ai',
        name: 'Cashfree Production Fulfillment',
      },
      actorLabel: `Cashfree Production (${params.source})`,
      auditDetails: `Issued Lifetime license ({{maskedKey}}) via Cashfree Production order ${params.orderId} (payment ${params.cfPaymentId}).`,
      nowMs: prepareNowMs,
      customKeyGenerator: deps.customKeyGenerator,
    },
    { firestore: db, env: deps.env }
  );

  if (!prepared.success) {
    throw new Error(prepared.error);
  }

  const licenseRecord = prepared.data.record;

  try {
    return await db.runTransaction(async (tx): Promise<FulfillmentResult> => {
      const txNowIso = new Date(nowMsFn()).toISOString();

      // Re-read authoritative order inside transaction
      const orderSnap = await tx.get(PAYMENT_ORDERS_COLLECTION, params.orderId);
      if (!orderSnap.exists || !orderSnap.data) {
        return {
          outcome: 'order_not_found',
          order: null,
          licenseId: null,
          duplicate: false,
          error: 'Payment order not found.',
        };
      }

      const currentOrder = orderSnap.data as PaymentOrderRecord;

      if (currentOrder.environment !== params.expectedEnvironment) {
        return {
          outcome: 'environment_mismatch',
          order: currentOrder,
          licenseId: null,
          duplicate: false,
          error: `Cross-environment payment mismatch: order belongs to "${currentOrder.environment}" while server is configured for "${params.expectedEnvironment}".`,
        };
      }

      // Idempotency guard #1: order already fulfilled
      if (currentOrder.status === 'FULFILLED' || currentOrder.licenseId) {
        return {
          outcome: 'already_fulfilled',
          order: currentOrder,
          licenseId: currentOrder.licenseId,
          duplicate: true,
        };
      }

      // Idempotency guard #2: webhook event already processed
      if (params.webhookEventDocId) {
        const eventSnap = await tx.get(
          PAYMENT_WEBHOOK_EVENTS_COLLECTION,
          params.webhookEventDocId
        );
        if (eventSnap.exists) {
          return {
            outcome: 'duplicate_event',
            order: currentOrder,
            licenseId: (eventSnap.data?.licenseId as string | null) ?? null,
            duplicate: true,
          };
        }
      }

      // Idempotency guard #3: cf_payment_id already claimed
      const claimSnap = await tx.get(PAYMENT_CLAIMS_COLLECTION, params.cfPaymentId);
      if (claimSnap.exists) {
        return {
          outcome: 'duplicate_payment',
          order: currentOrder,
          licenseId: (claimSnap.data?.licenseId as string | null) ?? null,
          duplicate: true,
        };
      }

      // Idempotency guard #4: one active/unactivated Lifetime license per Google account.
      // Revoked licenses (or revoked licenses explicitly deleted by admin) may be replaced
      // by a new purchase; concurrent new orders remain serialized via the lock document.
      const userLockSnap = await tx.get(PAYMENT_USER_LOCKS_COLLECTION, currentOrder.userSub);
      const replacingInactiveUserLock = userLockSnap.exists;
      if (userLockSnap.exists && userLockSnap.data) {
        const lockedLicenseId =
          typeof userLockSnap.data.licenseId === 'string'
            ? userLockSnap.data.licenseId.trim()
            : '';
        const lockedLicenseSnap =
          lockedLicenseId && userLockSnap.data.licenseDeletedAfterRevocation !== true
            ? await tx.get('licenses', lockedLicenseId)
            : null;
        if (isUserLockActiveOwnership(userLockSnap.data, lockedLicenseSnap)) {
          const duplicateOrder: PaymentOrderRecord = {
            ...currentOrder,
            status: 'DUPLICATE_PAYMENT',
            cfPaymentId: params.cfPaymentId,
            failureReason: 'Google account already has a fulfilled Lifetime License purchase.',
            updatedAt: txNowIso,
          };
          tx.set(PAYMENT_ORDERS_COLLECTION, params.orderId, duplicateOrder);
          if (params.webhookEventDocId) {
            tx.set(
              PAYMENT_WEBHOOK_EVENTS_COLLECTION,
              params.webhookEventDocId,
              {
                eventDocId: params.webhookEventDocId,
                eventType: params.webhookEventType || 'PAYMENT_SUCCESS_WEBHOOK',
                environment: params.expectedEnvironment,
                orderId: params.orderId,
                cfPaymentId: params.cfPaymentId,
                webhookTimestamp: params.webhookTimestamp || '',
                status: 'DUPLICATE_PAYMENT',
                licenseId: (userLockSnap.data?.licenseId as string | null) ?? null,
                processedAt: txNowIso,
              } satisfies PaymentWebhookEventRecord,
              { precondition: { exists: false } }
            );
          }
          return {
            outcome: 'duplicate_user_license',
            order: duplicateOrder,
            licenseId: (userLockSnap.data?.licenseId as string | null) ?? null,
            duplicate: true,
          };
        }
      }

      // Verify amounts again inside transaction against persisted order
      if (
        !isExactLifetimeAmount(currentOrder.amount) ||
        !isInrCurrency(currentOrder.currency) ||
        !isExactLifetimeAmount(params.verifiedAmount) ||
        !isInrCurrency(params.verifiedCurrency)
      ) {
        const mismatchOrder: PaymentOrderRecord = {
          ...currentOrder,
          status: 'AMOUNT_MISMATCH',
          cfPaymentId: params.cfPaymentId,
          mismatchDetails: `Amount/currency mismatch during transaction commit.`,
          updatedAt: txNowIso,
        };
        tx.set(PAYMENT_ORDERS_COLLECTION, params.orderId, mismatchOrder);
        return {
          outcome: 'amount_mismatch',
          order: mismatchOrder,
          licenseId: null,
          duplicate: false,
          error: 'Amount or currency mismatch.',
        };
      }

      const fulfilledOrder: PaymentOrderRecord = {
        ...currentOrder,
        status: 'FULFILLED',
        cfPaymentId: params.cfPaymentId,
        licenseId: licenseRecord.id,
        maskedKey: licenseRecord.maskedKey,
        fulfilledAt: txNowIso,
        fulfilledBy: params.source,
        failureReason: null,
        mismatchDetails: null,
        updatedAt: txNowIso,
      };

      const claimRecord: PaymentClaimRecord = {
        cfPaymentId: params.cfPaymentId,
        orderId: params.orderId,
        licenseId: licenseRecord.id,
        userSub: currentOrder.userSub,
        amount: CASHFREE_LIFETIME_ORDER_AMOUNT_INR,
        currency: CASHFREE_ORDER_CURRENCY,
        environment: params.expectedEnvironment,
        source: params.source,
        createdAt: txNowIso,
      };

      const userLockRecord: PaymentUserLockRecord = {
        userSub: currentOrder.userSub,
        orderId: params.orderId,
        licenseId: licenseRecord.id,
        cfPaymentId: params.cfPaymentId,
        environment: params.expectedEnvironment,
        createdAt: txNowIso,
      };

      // Stage all writes atomically with create-only preconditions
      tx.set('licenses', licenseRecord.id, licenseRecord, {
        precondition: { exists: false },
      });
      tx.set(PAYMENT_CLAIMS_COLLECTION, params.cfPaymentId, claimRecord, {
        precondition: { exists: false },
      });
      tx.set(
        PAYMENT_USER_LOCKS_COLLECTION,
        currentOrder.userSub,
        userLockRecord,
        replacingInactiveUserLock ? undefined : { precondition: { exists: false } }
      );
      tx.set(PAYMENT_ORDERS_COLLECTION, params.orderId, fulfilledOrder);

      if (params.webhookEventDocId) {
        tx.set(
          PAYMENT_WEBHOOK_EVENTS_COLLECTION,
          params.webhookEventDocId,
          {
            eventDocId: params.webhookEventDocId,
            eventType: params.webhookEventType || 'PAYMENT_SUCCESS_WEBHOOK',
            environment: params.expectedEnvironment,
            orderId: params.orderId,
            cfPaymentId: params.cfPaymentId,
            webhookTimestamp: params.webhookTimestamp || '',
            status: 'PROCESSED',
            licenseId: licenseRecord.id,
            processedAt: txNowIso,
          } satisfies PaymentWebhookEventRecord,
          { precondition: { exists: false } }
        );
      }

      return {
        outcome: 'fulfilled',
        order: fulfilledOrder,
        licenseId: licenseRecord.id,
        duplicate: false,
      };
    });
  } catch (err) {
    // Handle concurrent edge commit precondition conflict gracefully by re-reading authoritative records
    if (isStoragePreconditionError(err)) {
      const latestSnap = await db.getDocumentById(PAYMENT_ORDERS_COLLECTION, params.orderId);
      let latestOrder =
        latestSnap.exists && latestSnap.data
          ? (latestSnap.data as PaymentOrderRecord)
          : initialOrder;

      if (latestOrder.status === 'FULFILLED' && latestOrder.licenseId) {
        return {
          outcome: 'already_fulfilled',
          order: latestOrder,
          licenseId: latestOrder.licenseId,
          duplicate: true,
        };
      }

      const claimSnap = await db.getDocumentById(PAYMENT_CLAIMS_COLLECTION, params.cfPaymentId);
      if (claimSnap.exists) {
        return {
          outcome: 'duplicate_payment',
          order: latestOrder,
          licenseId: (claimSnap.data?.licenseId as string | null) ?? null,
          duplicate: true,
        };
      }

      const userLockSnap = await db.getDocumentById(
        PAYMENT_USER_LOCKS_COLLECTION,
        latestOrder.userSub
      );
      if (userLockSnap.exists && userLockSnap.data) {
        const lockedLicenseId =
          typeof userLockSnap.data.licenseId === 'string'
            ? userLockSnap.data.licenseId.trim()
            : '';
        if (userLockSnap.data.orderId === params.orderId) {
          return {
            outcome: 'already_fulfilled',
            order: latestOrder,
            licenseId: lockedLicenseId || null,
            duplicate: true,
          };
        }

        const lockedLicenseSnap =
          lockedLicenseId && userLockSnap.data.licenseDeletedAfterRevocation !== true
            ? await db.getDocumentById('licenses', lockedLicenseId)
            : null;
        if (isUserLockActiveOwnership(userLockSnap.data, lockedLicenseSnap)) {
          if (latestOrder.status === 'PENDING') {
            const conflictIso = new Date(nowMsFn()).toISOString();
            await db
              .runTransaction(async (tx) => {
                const snap = await tx.get(PAYMENT_ORDERS_COLLECTION, params.orderId);
                if (!snap.exists || !snap.data) return;
                const current = snap.data as PaymentOrderRecord;
                if (current.status === 'FULFILLED' || current.licenseId) return;
                if (current.status === 'PENDING') {
                  const duplicateOrder: PaymentOrderRecord = {
                    ...current,
                    status: 'DUPLICATE_PAYMENT',
                    cfPaymentId: params.cfPaymentId,
                    failureReason:
                      'Google account already has a fulfilled Lifetime License purchase.',
                    updatedAt: conflictIso,
                  };
                  tx.set(PAYMENT_ORDERS_COLLECTION, params.orderId, duplicateOrder);
                  latestOrder = duplicateOrder;
                }
              })
              .catch(() => {});
          }

          return {
            outcome: 'duplicate_user_license',
            order: latestOrder,
            licenseId: lockedLicenseId || null,
            duplicate: true,
          };
        }
      }
    }
    throw err;
  }
}

export interface VerifyOrderResult {
  success: boolean;
  status: number;
  code?: string;
  error?: string;
  order?: SafePaymentOrderView;
  verifiedWithCashfree?: boolean;
  duplicate?: boolean;
}

/**
 * Authoritative server-side verification against Cashfree Production PG API.
 * Browser redirects/query strings are never trusted as proof of payment.
 */
export async function verifyPaymentOrder(
  orderId: string,
  user: ZoyaUserRecord,
  deps: WorkerPaymentServiceDeps
): Promise<VerifyOrderResult> {
  if (!user || !user.googleSub || !user.emailVerified) {
    return {
      success: false,
      status: 401,
      code: 'AUTH_REQUIRED',
      error: 'A verified Google account session is required.',
    };
  }

  if (!isValidPaymentOrderId(orderId)) {
    return {
      success: false,
      status: 400,
      code: 'INVALID_ORDER_ID',
      error: 'Invalid payment order identifier.',
    };
  }

  const db = assertFirestoreReady(deps.firestore);
  const cleanOrderId = orderId.trim();
  const orderSnap = await db.getDocumentById(PAYMENT_ORDERS_COLLECTION, cleanOrderId);
  if (!orderSnap.exists || !orderSnap.data) {
    return {
      success: false,
      status: 404,
      code: 'ORDER_NOT_FOUND',
      error: 'Payment order not found.',
    };
  }

  const order = orderSnap.data as PaymentOrderRecord;
  if (order.userSub !== user.googleSub) {
    return {
      success: false,
      status: 403,
      code: 'UNAUTHORIZED',
      error: 'You are not authorized to view or verify this payment order.',
    };
  }

  let cfConfig;
  try {
    cfConfig = getCashfreeConfig(deps.env);
  } catch (err) {
    if (err instanceof CashfreeConfigError) {
      return { success: false, status: err.status, code: err.code, error: err.message };
    }
    throw err;
  }

  // Strictly block non-production/legacy order verification under production mode
  if (order.environment !== cfConfig.environment) {
    return {
      success: false,
      status: 409,
      code: 'ENVIRONMENT_MISMATCH',
      error: `Payment order belongs to "${order.environment}" and cannot be verified under "${cfConfig.environment}" mode.`,
    };
  }

  // Already fulfilled: return authoritative persisted state without extra external calls
  if (order.status === 'FULFILLED') {
    return {
      success: true,
      status: 200,
      order: toSafePaymentOrderView(order),
      verifiedWithCashfree: false,
      duplicate: true,
    };
  }

  let cfOrder;
  let cfPayments;
  try {
    [cfOrder, cfPayments] = await Promise.all([
      fetchCashfreeOrder(cleanOrderId, cfConfig, deps.fetchFn),
      fetchCashfreeOrderPayments(cleanOrderId, cfConfig, deps.fetchFn),
    ]);
  } catch (err) {
    if (err instanceof CashfreeApiError) {
      return { success: false, status: err.status, code: err.code, error: err.message };
    }
    throw err;
  }

  const returnedVerifyOrderId =
    typeof cfOrder.order_id === 'string' ? cfOrder.order_id.trim() : '';
  if (!returnedVerifyOrderId || returnedVerifyOrderId !== cleanOrderId) {
    return {
      success: false,
      status: 502,
      code: 'CASHFREE_ORDER_MISMATCH',
      error: 'Cashfree order ID mismatch.',
    };
  }

  const orderStatusUpper = String(cfOrder.order_status || '').trim().toUpperCase();
  const selection = selectDeterministicSuccessfulPayment(cfPayments);
  const winningPayment = selection.payment;
  const cfPaymentId = selection.cfPaymentId;

  // Check if Cashfree reports a PAID order with a validated SUCCESS payment
  if (orderStatusUpper === 'PAID' && winningPayment && cfPaymentId) {
    const orderAmountOk =
      isExactLifetimeAmount(cfOrder.order_amount) && isInrCurrency(cfOrder.order_currency);
    const paymentAmountOk =
      isExactLifetimeAmount(winningPayment.payment_amount) &&
      isInrCurrency(winningPayment.payment_currency);

    const verifiedAmount = !orderAmountOk
      ? typeof cfOrder.order_amount === 'number'
        ? cfOrder.order_amount
        : NaN
      : paymentAmountOk
        ? Number(winningPayment.payment_amount)
        : typeof winningPayment.payment_amount === 'number'
          ? winningPayment.payment_amount
          : NaN;
    const verifiedCurrency = !orderAmountOk
      ? String(cfOrder.order_currency ?? '')
      : String(winningPayment.payment_currency ?? '');

    const result = await fulfillVerifiedOrderAtomically(
      {
        orderId: cleanOrderId,
        cfPaymentId,
        verifiedAmount,
        verifiedCurrency,
        expectedEnvironment: cfConfig.environment,
        source: 'server_verify',
      },
      deps
    );

    if (result.outcome === 'environment_mismatch') {
      return {
        success: false,
        status: 409,
        code: 'ENVIRONMENT_MISMATCH',
        error: result.error || 'Payment order environment mismatch.',
        verifiedWithCashfree: true,
      };
    }

    if (result.outcome === 'amount_mismatch') {
      return {
        success: false,
        status: 400,
        code: 'AMOUNT_MISMATCH',
        error: result.error || 'Verified payment amount or currency does not match ₹299 INR.',
        order: result.order ? toSafePaymentOrderView(result.order) : undefined,
        verifiedWithCashfree: true,
      };
    }

    if (result.outcome === 'duplicate_payment' || result.outcome === 'duplicate_user_license') {
      return {
        success: false,
        status: 409,
        code:
          result.outcome === 'duplicate_payment'
            ? 'DUPLICATE_PAYMENT'
            : 'LICENSE_ALREADY_PURCHASED',
        error:
          result.outcome === 'duplicate_payment'
            ? 'This payment ID has already been claimed for a license.'
            : 'This Google account already has a fulfilled Lifetime License purchase.',
        order: result.order ? toSafePaymentOrderView(result.order) : undefined,
        verifiedWithCashfree: true,
        duplicate: true,
      };
    }

    return {
      success: true,
      status: 200,
      order: result.order ? toSafePaymentOrderView(result.order) : toSafePaymentOrderView(order),
      verifiedWithCashfree: true,
      duplicate: result.duplicate,
    };
  }

  // Handle explicit terminal failure/expiry without overwriting FULFILLED orders
  const nowIso = new Date((deps.nowMsFn ?? (() => Date.now()))()).toISOString();
  if (
    order.status === 'PENDING' &&
    (orderStatusUpper === 'EXPIRED' || orderStatusUpper === 'TERMINATED')
  ) {
    const expiredOrder: PaymentOrderRecord = {
      ...order,
      status: 'EXPIRED',
      updatedAt: nowIso,
    };
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(PAYMENT_ORDERS_COLLECTION, cleanOrderId);
      if (snap.exists && snap.data?.status === 'PENDING') {
        tx.set(PAYMENT_ORDERS_COLLECTION, cleanOrderId, expiredOrder);
      }
    });
    return {
      success: true,
      status: 200,
      order: toSafePaymentOrderView(expiredOrder),
      verifiedWithCashfree: true,
    };
  }

  return {
    success: true,
    status: 200,
    order: toSafePaymentOrderView(order),
    verifiedWithCashfree: true,
  };
}

export interface WebhookHandlingResult {
  httpStatus: number;
  body: Record<string, unknown>;
}

/**
 * Handles official Cashfree Webhook callbacks (`POST /api/payments/cashfree/webhook`)
 * strictly in production mode.
 * - Strictly verifies raw-body HMAC-SHA256 Base64 signature + replay window before parsing JSON.
 * - Handles SUCCESS, FAILED, USER_DROPPED, REFUND, and CHARGEBACK/DISPUTE events securely.
 * - Rejects cross-environment mismatches fail closed.
 * - Records refund/chargeback events persistently and flags linked orders/licenses for admin review.
 */
export async function handleCashfreeWebhook(
  rawBody: string,
  headers: Headers,
  deps: WorkerPaymentServiceDeps
): Promise<WebhookHandlingResult> {
  let cfConfig;
  try {
    cfConfig = getCashfreeConfig(deps.env);
  } catch (err) {
    if (err instanceof CashfreeConfigError) {
      return {
        httpStatus: err.status,
        body: { success: false, code: err.code, error: err.message },
      };
    }
    throw err;
  }

  const webhookTimestamp = headers.get('x-webhook-timestamp');
  const webhookSignature = headers.get('x-webhook-signature');
  const nowMs = (deps.nowMsFn ?? (() => Date.now()))();

  const sigCheck = await verifyCashfreeWebhookSignature({
    timestamp: webhookTimestamp,
    signature: webhookSignature,
    rawBody,
    secretKey: cfConfig.secretKey,
    nowMs,
  });

  if (!sigCheck.valid) {
    return {
      httpStatus: 401,
      body: {
        success: false,
        code: 'INVALID_WEBHOOK_SIGNATURE',
        error: 'Webhook signature verification failed.',
        reason: sigCheck.reason,
      },
    };
  }

  let payload: Record<string, any>;
  try {
    const parsed = JSON.parse(rawBody);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Payload must be a JSON object.');
    }
    payload = parsed as Record<string, any>;
  } catch {
    return {
      httpStatus: 400,
      body: {
        success: false,
        code: 'INVALID_WEBHOOK_JSON',
        error: 'Invalid webhook JSON payload.',
      },
    };
  }

  const eventType = sanitizeText(payload.type, 80).toUpperCase();
  const orderData =
    payload.data?.order && typeof payload.data.order === 'object' ? payload.data.order : {};
  const orderDetailsData =
    payload.data?.order_details &&
    typeof payload.data.order_details === 'object' &&
    !Array.isArray(payload.data.order_details)
      ? payload.data.order_details
      : {};
  const paymentData =
    payload.data?.payment && typeof payload.data.payment === 'object' ? payload.data.payment : {};
  const refundData =
    payload.data?.refund && typeof payload.data.refund === 'object' ? payload.data.refund : {};
  const disputeData =
    payload.data?.dispute && typeof payload.data.dispute === 'object' ? payload.data.dispute : {};

  const orderId =
    (typeof orderData.order_id === 'string' && orderData.order_id.trim()) ||
    (typeof orderDetailsData.order_id === 'string' && orderDetailsData.order_id.trim()) ||
    (typeof refundData.order_id === 'string' && refundData.order_id.trim()) ||
    (typeof disputeData.order_id === 'string' && disputeData.order_id.trim()) ||
    '';
  const cfPaymentId =
    sanitizeCfPaymentId(paymentData.cf_payment_id) ||
    sanitizeCfPaymentId(orderDetailsData.cf_payment_id) ||
    sanitizeCfPaymentId(refundData.cf_payment_id) ||
    sanitizeCfPaymentId(disputeData.cf_payment_id);
  const paymentStatus = sanitizeText(paymentData.payment_status, 40).toUpperCase();

  const isSuccessEvent = eventType === 'PAYMENT_SUCCESS_WEBHOOK';
  const isFailureEvent =
    eventType === 'PAYMENT_FAILED_WEBHOOK' || eventType === 'PAYMENT_USER_DROPPED_WEBHOOK';
  const isRefundEvent = eventType.includes('REFUND');
  const isDisputeEvent = eventType.includes('CHARGEBACK') || eventType.includes('DISPUTE');
  const isFailureWebhookForOrder =
    Boolean(orderId) && isValidPaymentOrderId(orderId) && isFailureEvent;

  // Handle validly signed non-payment test / informational events immediately (before Firestore
  // readiness checks) so Cashfree Dashboard webhook tests return HTTP 200 without issuing licenses.
  if (!isSuccessEvent && !isFailureWebhookForOrder && !isRefundEvent && !isDisputeEvent) {
    return {
      httpStatus: 200,
      body: {
        received: true,
        eventType,
        licenseIssued: false,
      },
    };
  }

  const db = assertFirestoreReady(deps.firestore);

  // Handle refund, chargeback, and dispute webhooks with persistent audit logging and admin review flags.
  if (isRefundEvent || isDisputeEvent) {
    const cfRefundId =
      sanitizeCfPaymentId(refundData.cf_refund_id) ||
      sanitizeCfPaymentId(refundData.refund_id) ||
      sanitizeCfPaymentId(disputeData.dispute_id);
    const refundStatus = sanitizeText(
      refundData.refund_status || disputeData.dispute_status,
      40
    ).toUpperCase();
    const rawRefundAmount = isRefundEvent ? refundData.refund_amount : disputeData.dispute_amount;
    const refundAmount =
      typeof rawRefundAmount === 'number' && Number.isFinite(rawRefundAmount) && rawRefundAmount >= 0
        ? rawRefundAmount
        : null;

    const validOrder = Boolean(orderId) && isValidPaymentOrderId(orderId);
    const safeOrderId = validOrder ? orderId : null;

    const eventDocId = (
      await sha256Hex(
        `${eventType}:${safeOrderId || 'none'}:${cfPaymentId || 'none'}:${cfRefundId || 'none'}:${refundStatus || 'none'}`
      )
    ).slice(0, 48);

    const eventStatus: PaymentWebhookEventStatus = isDisputeEvent
      ? 'DISPUTE_REVIEW_REQUIRED'
      : refundStatus === 'SUCCESS'
        ? 'REFUND_RECORDED'
        : 'REFUND_REVIEW_REQUIRED';
    const auditAction = isDisputeEvent ? 'chargeback_review' : 'refund_review';
    const nowIso = new Date(nowMs).toISOString();
    const reviewSummary = isDisputeEvent
      ? `Cashfree Production dispute/chargeback (${eventType}${cfRefundId ? `, ref ${cfRefundId}` : ''}${refundStatus ? `, status ${refundStatus}` : ''}). Admin review required.`
      : `Cashfree Production refund event (${eventType}${refundStatus ? `, status ${refundStatus}` : ''}${cfRefundId ? `, refund ${cfRefundId}` : ''}${refundAmount !== null ? `, amount ₹${refundAmount}` : ''}). Admin review required.`;

    const txResult = await db.runTransaction(async (tx) => {
      // Firestore rule: all reads before writes
      const existingEvent = await tx.get(PAYMENT_WEBHOOK_EVENTS_COLLECTION, eventDocId);
      if (existingEvent.exists) {
        return {
          outcome: 'duplicate_event' as const,
          licenseId: (existingEvent.data?.licenseId as string | null) ?? null,
        };
      }

      const orderSnap = safeOrderId
        ? await tx.get(PAYMENT_ORDERS_COLLECTION, safeOrderId)
        : null;

      if (orderSnap && orderSnap.exists && orderSnap.data) {
        const orderRecord = orderSnap.data as PaymentOrderRecord;
        if (orderRecord.environment !== cfConfig.environment) {
          return {
            outcome: 'environment_mismatch' as const,
            orderEnvironment: orderRecord.environment,
          };
        }
      }

      const orderRecord =
        orderSnap && orderSnap.exists && orderSnap.data
          ? (orderSnap.data as PaymentOrderRecord)
          : null;
      const linkedLicenseId = orderRecord?.licenseId || null;
      const licenseSnap = linkedLicenseId ? await tx.get('licenses', linkedLicenseId) : null;

      if (orderRecord && safeOrderId) {
        const updatedOrder: PaymentOrderRecord = {
          ...orderRecord,
          status:
            isRefundEvent && refundStatus === 'SUCCESS'
              ? 'REFUNDED'
              : orderRecord.status,
          reviewRequired: true,
          reviewReason: sanitizeText(reviewSummary, 240),
          ...(isRefundEvent
            ? {
                lastRefundId: cfRefundId || orderRecord.lastRefundId || null,
                lastRefundStatus: refundStatus || orderRecord.lastRefundStatus || null,
                lastRefundAmount: refundAmount ?? orderRecord.lastRefundAmount ?? null,
                lastRefundAt: nowIso,
              }
            : {
                disputeStatus: refundStatus || eventType,
              }),
          updatedAt: nowIso,
        };
        tx.set(PAYMENT_ORDERS_COLLECTION, safeOrderId, updatedOrder);
      }

      let adminReviewFlagged = false;
      if (licenseSnap && licenseSnap.exists && licenseSnap.data) {
        const currentLicense = licenseSnap.data as LicenseRecord;
        const reviewEntry: LicenseAuditEntry = {
          id: `aud_${nowMs}_${randomHexBytes(4)}`,
          action: auditAction,
          timestamp: nowIso,
          actor: 'Cashfree Production (webhook)',
          details: sanitizeText(
            `${reviewSummary} Order ${safeOrderId || 'unknown'}${cfPaymentId ? ` (payment ${cfPaymentId})` : ''}.`,
            300
          ),
        };
        tx.set('licenses', currentLicense.id, {
          ...currentLicense,
          paymentReviewRequired: true,
          paymentReviewReason: sanitizeText(reviewSummary, 240),
          paymentReviewAt: nowIso,
          updatedAt: nowIso,
          auditLog: [...(Array.isArray(currentLicense.auditLog) ? currentLicense.auditLog : []), reviewEntry],
        });
        adminReviewFlagged = true;
      }

      tx.set(
        PAYMENT_WEBHOOK_EVENTS_COLLECTION,
        eventDocId,
        {
          eventDocId,
          eventType,
          environment: cfConfig.environment,
          orderId: safeOrderId,
          cfPaymentId: cfPaymentId || null,
          cfRefundId: cfRefundId || null,
          refundStatus: refundStatus || null,
          refundAmount,
          reviewRequired: true,
          webhookTimestamp: String(webhookTimestamp || '').trim(),
          status: eventStatus,
          licenseId: linkedLicenseId,
          processedAt: nowIso,
        } satisfies PaymentWebhookEventRecord,
        { precondition: { exists: false } }
      );

      return {
        outcome: 'recorded' as const,
        adminReviewFlagged,
        licenseId: linkedLicenseId,
      };
    });

    if (txResult.outcome === 'environment_mismatch') {
      return {
        httpStatus: 409,
        body: {
          received: false,
          code: 'ENVIRONMENT_MISMATCH',
          error: `Cross-environment webhook mismatch: order belongs to "${txResult.orderEnvironment}" while server is configured for "${cfConfig.environment}".`,
        },
      };
    }

    if (txResult.outcome === 'duplicate_event') {
      return {
        httpStatus: 200,
        body: {
          received: true,
          eventType,
          status: 'duplicate_event',
          duplicate: true,
          licenseIssued: false,
          reviewRequired: true,
          orderId: safeOrderId,
        },
      };
    }

    return {
      httpStatus: 200,
      body: {
        received: true,
        eventType,
        status: eventStatus,
        duplicate: false,
        licenseIssued: false,
        reviewRequired: true,
        adminReviewFlagged: txResult.adminReviewFlagged,
        orderId: safeOrderId,
      },
    };
  }

  // Deterministic event key prevents duplicate processing on webhook retries
  const eventDocId = (
    await sha256Hex(`${eventType}:${orderId || 'none'}:${cfPaymentId || 'none'}`)
  ).slice(0, 48);

  // Handle non-success failure events cleanly without issuing licenses or overwriting fulfilled orders
  if (!isSuccessEvent) {
    const nowIso = new Date(nowMs).toISOString();
    const failOutcome = await db
      .runTransaction(async (tx) => {
        const snap = await tx.get(PAYMENT_ORDERS_COLLECTION, orderId);
        if (snap.exists && snap.data) {
          const current = snap.data as PaymentOrderRecord;
          if (current.environment !== cfConfig.environment) {
            return { type: 'environment_mismatch' as const, orderEnv: current.environment };
          }
          if (current.status === 'PENDING') {
            tx.set(PAYMENT_ORDERS_COLLECTION, orderId, {
              ...current,
              status: 'FAILED',
              cfPaymentId: cfPaymentId || current.cfPaymentId || null,
              failureReason: sanitizeText(paymentData.payment_message, 200) || eventType,
              updatedAt: nowIso,
            });
          }
        }
        tx.set(
          PAYMENT_WEBHOOK_EVENTS_COLLECTION,
          eventDocId,
          {
            eventDocId,
            eventType,
            environment: cfConfig.environment,
            orderId,
            cfPaymentId,
            webhookTimestamp: String(webhookTimestamp || '').trim(),
            status: 'FAILED_ORDER',
            licenseId: null,
            processedAt: nowIso,
          } satisfies PaymentWebhookEventRecord,
          { precondition: { exists: false } }
        );
        return { type: 'ok' as const };
      })
      .catch((err) => {
        if (!isStoragePreconditionError(err)) throw err;
        return { type: 'duplicate' as const };
      });

    if (failOutcome.type === 'environment_mismatch') {
      return {
        httpStatus: 409,
        body: {
          received: false,
          code: 'ENVIRONMENT_MISMATCH',
          error: `Cross-environment webhook mismatch: order belongs to "${failOutcome.orderEnv}" while server is configured for "${cfConfig.environment}".`,
        },
      };
    }

    return {
      httpStatus: 200,
      body: {
        received: true,
        eventType,
        licenseIssued: false,
      },
    };
  }

  // Strictly validate PAYMENT_SUCCESS_WEBHOOK fields
  if (!isValidPaymentOrderId(orderId) || !cfPaymentId || paymentStatus !== 'SUCCESS') {
    return {
      httpStatus: 400,
      body: {
        success: false,
        code: 'INVALID_SUCCESS_WEBHOOK_FIELDS',
        error: 'Webhook success payload is missing required verified payment fields.',
      },
    };
  }

  const orderAmount = orderData.order_amount;
  const orderCurrency = orderData.order_currency;
  const paymentAmount = paymentData.payment_amount;
  const paymentCurrency = paymentData.payment_currency;

  const amountValid =
    isExactLifetimeAmount(orderAmount) &&
    isInrCurrency(orderCurrency) &&
    isExactLifetimeAmount(paymentAmount) &&
    isInrCurrency(paymentCurrency);

  const verifiedAmount = amountValid
    ? Number(paymentAmount)
    : Number.isFinite(Number(paymentAmount))
      ? Number(paymentAmount)
      : Number(orderAmount);
  const verifiedCurrency = amountValid
    ? String(paymentCurrency)
    : String(paymentCurrency || orderCurrency || '');

  const result = await fulfillVerifiedOrderAtomically(
    {
      orderId,
      cfPaymentId,
      verifiedAmount,
      verifiedCurrency,
      expectedEnvironment: cfConfig.environment,
      source: 'webhook',
      webhookEventDocId: eventDocId,
      webhookEventType: eventType,
      webhookTimestamp: String(webhookTimestamp || '').trim(),
    },
    deps
  );

  if (result.outcome === 'environment_mismatch') {
    return {
      httpStatus: 409,
      body: {
        received: false,
        code: 'ENVIRONMENT_MISMATCH',
        error: result.error || 'Cross-environment webhook mismatch.',
      },
    };
  }

  if (result.outcome === 'order_not_found') {
    return {
      httpStatus: 404,
      body: {
        received: false,
        code: 'ORDER_NOT_FOUND',
        error: 'Payment order not found.',
      },
    };
  }

  return {
    httpStatus: 200,
    body: {
      received: true,
      eventType,
      status: result.outcome,
      duplicate: result.duplicate,
      licenseIssued: result.outcome === 'fulfilled',
      orderId,
    },
  };
}
