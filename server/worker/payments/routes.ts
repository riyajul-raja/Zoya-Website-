/**
 * Cloudflare Worker HTTP handlers for Cashfree Sandbox Payment Gateway:
 * - POST /api/payments/cashfree/orders (verified Google session + CSRF same-origin)
 * - GET  /api/payments/cashfree/orders/:orderId/status (verified Google session + owner check)
 * - POST /api/payments/cashfree/verify (verified Google session + CSRF same-origin + owner check)
 * - POST /api/payments/cashfree/webhook (no session/CSRF; raw-body HMAC-SHA256 Base64 signature check)
 */

import {
  applyWorkerAuthSecurityHeaders,
  getAuthenticatedUserFromRequest,
  verifySameOriginRequest,
} from '../auth/userAuth';
import { WorkerLicenseStorageError } from '../licenses/service';
import { applyWorkerRateLimitHeaders, checkWorkerRateLimit } from '../rateLimit';
import type { WorkerRequestContext } from '../types';
import {
  createSandboxPaymentOrder,
  handleCashfreeSandboxWebhook,
  verifySandboxPaymentOrder,
} from './service';

const MAX_JSON_BODY_BYTES = 1024 * 1024; // 1 MB cap

function writeJson(headers: Headers, status: number, body: unknown): Response {
  headers.set('Content-Type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(body), {
    status,
    headers,
  });
}

function writeError(headers: Headers, status: number, message: string, code: string): Response {
  return writeJson(headers, status, {
    success: false,
    code,
    error: message,
  });
}

function applyWebhookHeaders(headers: Headers): void {
  headers.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  headers.set('X-Content-Type-Options', 'nosniff');
}

async function readBoundedRawBody(request: Request): Promise<string> {
  const rawText = await request.text();
  if (new TextEncoder().encode(rawText).byteLength > MAX_JSON_BODY_BYTES) {
    throw new Error('Request payload too large (max 1MB).');
  }
  return rawText;
}

function parseJsonObjectFromRaw(rawText: string): Record<string, unknown> {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error('Invalid JSON body.');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid JSON body.');
  }
  return parsed as Record<string, unknown>;
}

export async function handleWorkerPaymentRoutes(
  context: WorkerRequestContext
): Promise<Response | null> {
  const { request, env, ctx, pathname, method, services, fetchFn, nowMsFn } = context;

  const isPaymentPath =
    pathname === '/api/payments/cashfree' || pathname.startsWith('/api/payments/cashfree/');
  if (!isPaymentPath) {
    return null;
  }

  const nowMs = nowMsFn();
  const paymentDeps = {
    firestore: services.firestore,
    env,
    fetchFn,
    nowMsFn,
  };

  // ------------------------------------------------------------------
  // 1. POST /api/payments/cashfree/webhook
  //    Server-to-server callback: NO session cookie or CSRF origin check.
  //    Authenticated strictly via raw-body HMAC-SHA256 Base64 signature.
  // ------------------------------------------------------------------
  if (pathname === '/api/payments/cashfree/webhook') {
    const headers = new Headers();
    applyWebhookHeaders(headers);

    if (method !== 'POST') {
      headers.set('Allow', 'POST');
      return writeError(
        headers,
        405,
        `Method ${method} Not Allowed on /api/payments/cashfree/webhook. Expected POST.`,
        'METHOD_NOT_ALLOWED'
      );
    }

    let rawBody = '';
    try {
      rawBody = await readBoundedRawBody(request);
    } catch (err) {
      return writeError(
        headers,
        413,
        err instanceof Error ? err.message : 'Request payload too large.',
        'PAYLOAD_TOO_LARGE'
      );
    }

    try {
      const result = await handleCashfreeSandboxWebhook(rawBody, request.headers, paymentDeps);
      return writeJson(headers, result.httpStatus, result.body);
    } catch (err) {
      if (err instanceof WorkerLicenseStorageError) {
        return writeError(headers, 503, err.message, err.code);
      }
      return writeError(
        headers,
        503,
        'Unable to process payment webhook right now.',
        'WEBHOOK_PROCESSING_FAILED'
      );
    }
  }

  // All remaining routes require same-origin browser security headers + verified Google session
  const headers = new Headers();
  applyWorkerAuthSecurityHeaders(request, headers, env);

  if (method === 'OPTIONS') {
    return new Response(null, { status: 204, headers });
  }

  const authState = await getAuthenticatedUserFromRequest(
    request,
    env,
    services.firestore,
    ctx,
    nowMs
  );

  if (authState.storageUnavailable) {
    return writeError(
      headers,
      503,
      'Authentication storage is temporarily unavailable.',
      'STORAGE_UNAVAILABLE'
    );
  }

  if (!authState.authenticated || !authState.user || !authState.user.emailVerified) {
    return writeError(
      headers,
      401,
      'Please sign in with a verified Google account to continue.',
      'AUTH_REQUIRED'
    );
  }

  const rateLimit = checkWorkerRateLimit(request, {
    namespace: 'cashfree_payments',
    maxRequests: 30,
    windowMs: 60_000,
    nowMs,
  });
  applyWorkerRateLimitHeaders(headers, rateLimit);
  if (!rateLimit.allowed) {
    return writeError(
      headers,
      429,
      `Too many payment requests. Please retry in ${rateLimit.retryAfterSeconds}s.`,
      'RATE_LIMITED'
    );
  }

  try {
    // ------------------------------------------------------------------
    // 2. POST /api/payments/cashfree/orders
    // ------------------------------------------------------------------
    if (pathname === '/api/payments/cashfree/orders') {
      if (method !== 'POST') {
        headers.set('Allow', 'POST, OPTIONS');
        return writeError(
          headers,
          405,
          `Method ${method} Not Allowed. Expected POST.`,
          'METHOD_NOT_ALLOWED'
        );
      }

      if (!verifySameOriginRequest(request, env, { requireOriginOrReferer: true })) {
        return writeError(
          headers,
          403,
          'Cross-origin payment order requests are not permitted.',
          'CSRF_ORIGIN_MISMATCH'
        );
      }

      let body: Record<string, unknown> = {};
      try {
        const rawBody = await readBoundedRawBody(request);
        body = parseJsonObjectFromRaw(rawBody);
      } catch (err) {
        return writeError(
          headers,
          400,
          err instanceof Error ? err.message : 'Invalid JSON body.',
          'INVALID_JSON'
        );
      }

      const result = await createSandboxPaymentOrder(body, authState.user, paymentDeps);
      if (!result.success) {
        return writeError(
          headers,
          result.status,
          result.error || 'Failed to create Cashfree sandbox order.',
          result.code || 'ORDER_CREATE_FAILED'
        );
      }

      return writeJson(headers, result.status, {
        success: true,
        order: result.order,
      });
    }

    // ------------------------------------------------------------------
    // 3. POST /api/payments/cashfree/verify
    // ------------------------------------------------------------------
    if (pathname === '/api/payments/cashfree/verify') {
      if (method !== 'POST') {
        headers.set('Allow', 'POST, OPTIONS');
        return writeError(
          headers,
          405,
          `Method ${method} Not Allowed. Expected POST.`,
          'METHOD_NOT_ALLOWED'
        );
      }

      if (!verifySameOriginRequest(request, env, { requireOriginOrReferer: true })) {
        return writeError(
          headers,
          403,
          'Cross-origin payment verification requests are not permitted.',
          'CSRF_ORIGIN_MISMATCH'
        );
      }

      let body: Record<string, unknown> = {};
      try {
        const rawBody = await readBoundedRawBody(request);
        body = parseJsonObjectFromRaw(rawBody);
      } catch (err) {
        return writeError(
          headers,
          400,
          err instanceof Error ? err.message : 'Invalid JSON body.',
          'INVALID_JSON'
        );
      }

      const orderId =
        typeof body.orderId === 'string'
          ? body.orderId.trim()
          : typeof body.order_id === 'string'
            ? body.order_id.trim()
            : '';

      const result = await verifySandboxPaymentOrder(orderId, authState.user, paymentDeps);
      if (!result.success) {
        return writeError(
          headers,
          result.status,
          result.error || 'Payment verification failed.',
          result.code || 'VERIFY_FAILED'
        );
      }

      return writeJson(headers, result.status, {
        success: true,
        order: result.order,
        verifiedWithCashfree: result.verifiedWithCashfree,
        duplicate: result.duplicate,
      });
    }

    // ------------------------------------------------------------------
    // 4. GET /api/payments/cashfree/orders/:orderId/status
    // ------------------------------------------------------------------
    const statusMatch = pathname.match(/^\/api\/payments\/cashfree\/orders\/([^/]+)\/status$/);
    if (statusMatch) {
      if (method !== 'GET') {
        headers.set('Allow', 'GET, OPTIONS');
        return writeError(
          headers,
          405,
          `Method ${method} Not Allowed. Expected GET.`,
          'METHOD_NOT_ALLOWED'
        );
      }

      let orderId = '';
      try {
        orderId = decodeURIComponent(statusMatch[1] || '').trim();
      } catch {
        return writeError(
          headers,
          400,
          'Invalid payment order identifier.',
          'INVALID_ORDER_ID'
        );
      }
      const result = await verifySandboxPaymentOrder(orderId, authState.user, paymentDeps);
      if (!result.success) {
        return writeError(
          headers,
          result.status,
          result.error || 'Unable to verify payment status.',
          result.code || 'STATUS_CHECK_FAILED'
        );
      }

      return writeJson(headers, result.status, {
        success: true,
        order: result.order,
        verifiedWithCashfree: result.verifiedWithCashfree,
        duplicate: result.duplicate,
      });
    }

    return null;
  } catch (err) {
    if (err instanceof WorkerLicenseStorageError) {
      return writeError(headers, 503, err.message, err.code);
    }
    return writeError(
      headers,
      503,
      'Persistent payment storage is temporarily unavailable.',
      'STORAGE_UNAVAILABLE'
    );
  }
}
