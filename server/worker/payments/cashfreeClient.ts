/**
 * Pure WebCrypto Cashfree PG API client & official webhook signature verifier.
 *
 * Security guarantees:
 * - Environment-aware ('sandbox' | 'production') with strict base URL selection:
 *   - sandbox    -> https://sandbox.cashfree.com/pg
 *   - production -> https://api.cashfree.com/pg
 * - Fails closed on unknown environment, missing/cross-environment credentials, or malformed API version.
 * - Blocks Cashfree production mode inside isolated sandbox Workers.
 * - Never logs or returns client secrets.
 * - Verifies Cashfree webhook HMAC-SHA256(timestamp + rawBody, secretKey) encoded in standard Base64
 *   using constant-time comparison and a replay-protection timestamp window.
 */

import { encodeUtf8, timingSafeStringEqual } from '../auth/crypto';
import type { FetchLike } from '../firestore/auth';
import { isIsolatedSandboxWorkerEnvironment } from '../firestore/auth';
import type { WorkerEnv } from '../types';
import {
  CASHFREE_DEFAULT_API_VERSION,
  CASHFREE_LIFETIME_ORDER_AMOUNT_INR,
  CASHFREE_ORDER_CURRENCY,
  CASHFREE_PRODUCTION_BASE_URL,
  CASHFREE_REQUEST_TIMEOUT_MS,
  CASHFREE_SANDBOX_BASE_URL,
  CASHFREE_WEBHOOK_MAX_SKEW_MS,
  type CashfreeApiOrderResponse,
  type CashfreeApiPaymentItem,
  type CashfreeEnvironment,
} from './types';

export interface CashfreeConfig {
  clientId: string;
  secretKey: string;
  environment: CashfreeEnvironment;
  apiVersion: string;
  baseUrl: typeof CASHFREE_SANDBOX_BASE_URL | typeof CASHFREE_PRODUCTION_BASE_URL;
}

export class CashfreeConfigError extends Error {
  public readonly status = 503;

  constructor(
    message: string,
    public readonly code:
      | 'CASHFREE_NOT_CONFIGURED'
      | 'CASHFREE_INVALID_ENVIRONMENT'
      | 'CASHFREE_INVALID_API_VERSION'
      | 'CASHFREE_CREDENTIAL_ENVIRONMENT_MISMATCH'
      | 'CASHFREE_SANDBOX_WORKER_PRODUCTION_BLOCKED' = 'CASHFREE_NOT_CONFIGURED'
  ) {
    super(message);
    this.name = 'CashfreeConfigError';
  }
}

export class CashfreeApiError extends Error {
  constructor(
    message: string,
    public readonly status = 502,
    public readonly code = 'CASHFREE_API_ERROR'
  ) {
    super(message);
    this.name = 'CashfreeApiError';
  }
}

const BASE64_CHUNK_SIZE = 0x2000;
const NUMERIC_MS_TIMESTAMP_REGEX = /^\d{12,15}$/;
const API_VERSION_DATE_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength &&
    bytes.buffer instanceof ArrayBuffer
  ) {
    return bytes.buffer;
  }
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function isValidApiVersionDate(raw: string): boolean {
  const match = raw.match(API_VERSION_DATE_REGEX);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!Number.isInteger(year) || year < 2020 || year > 2100) return false;
  if (!Number.isInteger(month) || month < 1 || month > 12) return false;
  if (!Number.isInteger(day) || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

export function getCashfreeBaseUrl(
  environment: CashfreeEnvironment
): typeof CASHFREE_SANDBOX_BASE_URL | typeof CASHFREE_PRODUCTION_BASE_URL {
  return environment === 'production' ? CASHFREE_PRODUCTION_BASE_URL : CASHFREE_SANDBOX_BASE_URL;
}

/**
 * Standard Base64 encoder (with '+', '/', '=' padding) required by Cashfree webhook signatures.
 */
export function encodeStandardBase64(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return '';
  const parts: string[] = [];
  for (let i = 0; i < bytes.byteLength; i += BASE64_CHUNK_SIZE) {
    const slice = bytes.subarray(i, Math.min(i + BASE64_CHUNK_SIZE, bytes.byteLength));
    parts.push(String.fromCharCode(...slice));
  }
  return btoa(parts.join(''));
}

/**
 * Resolves and validates Cashfree PG credentials from server-side Worker bindings.
 * Strictly supports 'sandbox' and 'production' with fail-closed validation.
 */
export function getCashfreeConfig(env: Partial<WorkerEnv>): CashfreeConfig {
  const rawEnv = String(env.CASHFREE_ENV || '').trim().toLowerCase();

  if (rawEnv !== 'sandbox' && rawEnv !== 'production') {
    throw new CashfreeConfigError(
      'CASHFREE_ENV must be explicitly set to "sandbox" or "production".',
      'CASHFREE_INVALID_ENVIRONMENT'
    );
  }

  const environment: CashfreeEnvironment = rawEnv;

  if (environment === 'production' && isIsolatedSandboxWorkerEnvironment(env)) {
    throw new CashfreeConfigError(
      'Cashfree production mode is not permitted on an isolated sandbox Worker.',
      'CASHFREE_SANDBOX_WORKER_PRODUCTION_BLOCKED'
    );
  }

  const clientId = String(env.CASHFREE_CLIENT_ID || '').trim();
  const secretKey = String(env.CASHFREE_SECRET_KEY || '').trim();

  if (!clientId || !secretKey) {
    throw new CashfreeConfigError(
      `Cashfree ${environment} credentials (CASHFREE_CLIENT_ID and CASHFREE_SECRET_KEY) are not configured on the server.`,
      'CASHFREE_NOT_CONFIGURED'
    );
  }

  // Fail closed when clearly mismatched sandbox/production key prefixes are configured
  const secretLower = secretKey.toLowerCase();
  const clientUpper = clientId.toUpperCase();
  if (
    environment === 'production' &&
    (secretLower.startsWith('cfsk_ma_test_') || clientUpper.startsWith('TEST'))
  ) {
    throw new CashfreeConfigError(
      'Cashfree sandbox credentials cannot be used when CASHFREE_ENV is set to "production".',
      'CASHFREE_CREDENTIAL_ENVIRONMENT_MISMATCH'
    );
  }
  if (environment === 'sandbox' && secretLower.startsWith('cfsk_ma_prod_')) {
    throw new CashfreeConfigError(
      'Cashfree production credentials cannot be used when CASHFREE_ENV is set to "sandbox".',
      'CASHFREE_CREDENTIAL_ENVIRONMENT_MISMATCH'
    );
  }

  const rawApiVersion = String(env.CASHFREE_API_VERSION || '').trim();
  if (rawApiVersion && !isValidApiVersionDate(rawApiVersion)) {
    throw new CashfreeConfigError(
      'CASHFREE_API_VERSION must be a valid YYYY-MM-DD date (e.g. "2025-01-01").',
      'CASHFREE_INVALID_API_VERSION'
    );
  }
  const apiVersion = rawApiVersion || CASHFREE_DEFAULT_API_VERSION;

  return {
    clientId,
    secretKey,
    environment,
    apiVersion,
    baseUrl: getCashfreeBaseUrl(environment),
  };
}

/**
 * Computes Cashfree official webhook HMAC-SHA256 signature:
 *   Base64(HMAC-SHA256(x-webhook-timestamp + rawBody, CASHFREE_SECRET_KEY))
 */
export async function computeCashfreeWebhookSignature(
  timestamp: string,
  rawBody: string,
  secretKey: string
): Promise<string> {
  const keyBytes = encodeUtf8(secretKey);
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(keyBytes),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );

  const signedPayload = encodeUtf8(`${timestamp}${rawBody}`);
  const macBuffer = await crypto.subtle.sign('HMAC', cryptoKey, toArrayBuffer(signedPayload));
  return encodeStandardBase64(new Uint8Array(macBuffer));
}

export type WebhookSignatureFailureReason =
  | 'missing_secret'
  | 'missing_headers'
  | 'invalid_timestamp'
  | 'timestamp_expired'
  | 'invalid_signature';

export async function verifyCashfreeWebhookSignature(params: {
  timestamp: string | null | undefined;
  signature: string | null | undefined;
  rawBody: string;
  secretKey: string;
  nowMs?: number;
  maxSkewMs?: number;
}): Promise<{ valid: true } | { valid: false; reason: WebhookSignatureFailureReason }> {
  const secretKey = String(params.secretKey || '').trim();
  if (!secretKey) {
    return { valid: false, reason: 'missing_secret' };
  }

  const timestamp = String(params.timestamp || '').trim();
  const signature = String(params.signature || '').trim();
  if (!timestamp || !signature || typeof params.rawBody !== 'string' || params.rawBody.length === 0) {
    return { valid: false, reason: 'missing_headers' };
  }

  if (!NUMERIC_MS_TIMESTAMP_REGEX.test(timestamp)) {
    return { valid: false, reason: 'invalid_timestamp' };
  }

  const timestampMs = Number(timestamp);
  if (!Number.isSafeInteger(timestampMs) || timestampMs <= 0) {
    return { valid: false, reason: 'invalid_timestamp' };
  }

  const nowMs = params.nowMs ?? Date.now();
  const maxSkewMs = params.maxSkewMs ?? CASHFREE_WEBHOOK_MAX_SKEW_MS;
  if (Math.abs(nowMs - timestampMs) > maxSkewMs) {
    return { valid: false, reason: 'timestamp_expired' };
  }

  const expectedSignature = await computeCashfreeWebhookSignature(
    timestamp,
    params.rawBody,
    secretKey
  );

  if (!timingSafeStringEqual(expectedSignature, signature)) {
    return { valid: false, reason: 'invalid_signature' };
  }

  return { valid: true };
}

function buildCashfreeHeaders(
  config: CashfreeConfig,
  extra?: Record<string, string>
): Record<string, string> {
  return {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'x-client-id': config.clientId,
    'x-client-secret': config.secretKey,
    'x-api-version': config.apiVersion,
    ...(extra || {}),
  };
}

function createTimeoutSignal(): AbortSignal | undefined {
  return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(CASHFREE_REQUEST_TIMEOUT_MS)
    : undefined;
}

function buildSafeErrorMessage(data: unknown, fallback: string): string {
  if (data && typeof data === 'object' && 'message' in data) {
    const raw = (data as { message?: unknown }).message;
    if (typeof raw === 'string' && raw.trim()) {
      return raw.trim().slice(0, 200);
    }
  }
  return fallback;
}

/**
 * Creates a Cashfree PG Order strictly locked to ₹299 INR for the configured environment.
 */
export async function createCashfreeOrder(
  params: {
    orderId: string;
    customerId: string;
    customerName: string;
    customerEmail: string;
    customerPhone: string;
    returnUrl: string;
    notifyUrl: string;
    orderExpiryIso: string;
    idempotencyKey?: string;
  },
  config: CashfreeConfig,
  fetchFn?: FetchLike
): Promise<CashfreeApiOrderResponse> {
  const fetchImpl = fetchFn ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const endpoint = `${config.baseUrl}/orders`;
  const timeoutSignal = createTimeoutSignal();
  const idempotencyKey =
    typeof params.idempotencyKey === 'string' && params.idempotencyKey.trim()
      ? params.idempotencyKey.trim()
      : crypto.randomUUID();

  const requestBody = {
    order_id: params.orderId,
    order_amount: CASHFREE_LIFETIME_ORDER_AMOUNT_INR,
    order_currency: CASHFREE_ORDER_CURRENCY,
    order_expiry_time: params.orderExpiryIso,
    order_note: 'Zoya Voice Assistant Lifetime License (One-Time Payment)',
    customer_details: {
      customer_id: params.customerId,
      customer_name: params.customerName,
      customer_email: params.customerEmail,
      customer_phone: params.customerPhone,
    },
    order_meta: {
      return_url: params.returnUrl,
      notify_url: params.notifyUrl,
    },
  };

  let response: Response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: buildCashfreeHeaders(config, {
        'x-idempotency-key': idempotencyKey,
      }),
      body: JSON.stringify(requestBody),
      ...(timeoutSignal ? { signal: timeoutSignal } : {}),
    });
  } catch {
    throw new CashfreeApiError(
      'Unable to reach Cashfree payment server. Please try again.',
      502,
      'CASHFREE_NETWORK_ERROR'
    );
  }

  const data = (await response.json().catch(() => ({}))) as CashfreeApiOrderResponse;
  if (!response.ok) {
    throw new CashfreeApiError(
      buildSafeErrorMessage(data, `Cashfree order creation failed (HTTP ${response.status}).`),
      502,
      'CASHFREE_ORDER_CREATE_FAILED'
    );
  }

  return data;
}

/**
 * Fetches authoritative order status directly from Cashfree PG API.
 */
export async function fetchCashfreeOrder(
  orderId: string,
  config: CashfreeConfig,
  fetchFn?: FetchLike
): Promise<CashfreeApiOrderResponse> {
  const fetchImpl = fetchFn ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const endpoint = `${config.baseUrl}/orders/${encodeURIComponent(orderId)}`;
  const timeoutSignal = createTimeoutSignal();

  let response: Response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'GET',
      headers: buildCashfreeHeaders(config),
      ...(timeoutSignal ? { signal: timeoutSignal } : {}),
    });
  } catch {
    throw new CashfreeApiError(
      'Unable to reach Cashfree verification server.',
      502,
      'CASHFREE_NETWORK_ERROR'
    );
  }

  const data = (await response.json().catch(() => ({}))) as CashfreeApiOrderResponse;
  if (!response.ok) {
    throw new CashfreeApiError(
      buildSafeErrorMessage(data, `Cashfree order lookup failed (HTTP ${response.status}).`),
      response.status === 404 ? 404 : 502,
      response.status === 404 ? 'CASHFREE_ORDER_NOT_FOUND' : 'CASHFREE_ORDER_LOOKUP_FAILED'
    );
  }

  return data;
}

/**
 * Fetches authoritative payment attempts for an order directly from Cashfree PG API.
 */
export async function fetchCashfreeOrderPayments(
  orderId: string,
  config: CashfreeConfig,
  fetchFn?: FetchLike
): Promise<CashfreeApiPaymentItem[]> {
  const fetchImpl = fetchFn ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const endpoint = `${config.baseUrl}/orders/${encodeURIComponent(orderId)}/payments`;
  const timeoutSignal = createTimeoutSignal();

  let response: Response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'GET',
      headers: buildCashfreeHeaders(config),
      ...(timeoutSignal ? { signal: timeoutSignal } : {}),
    });
  } catch {
    throw new CashfreeApiError(
      'Unable to reach Cashfree payments verification server.',
      502,
      'CASHFREE_NETWORK_ERROR'
    );
  }

  const data = (await response.json().catch(() => null)) as unknown;
  if (!response.ok) {
    throw new CashfreeApiError(
      buildSafeErrorMessage(data, `Cashfree payments lookup failed (HTTP ${response.status}).`),
      502,
      'CASHFREE_PAYMENTS_LOOKUP_FAILED'
    );
  }

  return Array.isArray(data) ? (data as CashfreeApiPaymentItem[]) : [];
}
