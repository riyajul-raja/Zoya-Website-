/**
 * Cloudflare Worker HTTP handlers for Account & License routes:
 * - GET  /api/account/dashboard
 * - POST /api/account/license/reveal
 * - POST /api/account/license/unbind (with post-commit license_unbound FCM push)
 * - POST /api/account/license/logout
 * - POST /api/licenses/activate
 * - POST /api/licenses/verify
 * - POST /api/licenses/validate
 * - POST /api/licenses/fcm/register
 * - GET  /api/licenses/jwks
 * - OPTIONS /api/account/* & /api/licenses/*
 */

import {
  applyWorkerAuthSecurityHeaders,
  clearUserSessionCookie,
  getAuthenticatedUserFromRequest,
  invalidateUserSessionFromRequest,
  verifySameOriginRequest,
} from '../auth/userAuth';
import { sendLicenseDeviceFcmNotification } from '../fcm/service';
import { applyWorkerRateLimitHeaders, checkWorkerRateLimit } from '../rateLimit';
import type { WorkerRequestContext } from '../types';
import { registerLicenseDeviceFcmToken } from './adminService';
import { getEntitlementPublicJwks } from './entitlementSigning';
import {
  EntitlementSigningConfigurationError,
  WorkerLicenseStorageError,
  activateLicenseForAndroid,
  getUserOwnedLicenseSummary,
  logoutLicenseForUser,
  revealLicenseKeyForUser,
  unbindLicenseDeviceForUser,
  validateLicenseForAndroid,
  verifyLicenseForAndroid,
} from './service';

const MAX_JSON_BODY_BYTES = 1024 * 1024; // 1MB safety cap matching server/apiHandler.ts

const ACCOUNT_ROUTE_PATHS = new Set([
  '/api/account/dashboard',
  '/api/account/license/reveal',
  '/api/account/license/unbind',
  '/api/account/license/logout',
]);

const LICENSE_ROUTE_PATHS = new Set([
  '/api/licenses/activate',
  '/api/licenses/verify',
  '/api/licenses/validate',
  '/api/licenses/fcm/register',
  '/api/licenses/jwks',
]);

function applyPublicLicenseCorsHeaders(headers: Headers): void {
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  headers.set(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, x-filename, Accept, X-Requested-With'
  );
  headers.set('X-Content-Type-Options', 'nosniff');
}

function writeJson(
  headers: Headers,
  status: number,
  body: unknown,
  cacheControl = 'no-store, no-cache, must-revalidate'
): Response {
  headers.set('Content-Type', 'application/json; charset=utf-8');
  if (!headers.has('Cache-Control') || cacheControl !== 'no-store, no-cache, must-revalidate') {
    headers.set('Cache-Control', cacheControl);
  }
  return new Response(JSON.stringify(body), {
    status,
    headers,
  });
}

function writeError(headers: Headers, status: number, message: string, code?: string): Response {
  return writeJson(headers, status, {
    success: false,
    ...(code ? { code } : status === 503 ? { code: 'STORAGE_UNAVAILABLE' } : {}),
    error: message,
  });
}

async function parseJsonBody<T>(request: Request): Promise<T> {
  const rawText = await request.text();
  if (new TextEncoder().encode(rawText).byteLength > MAX_JSON_BODY_BYTES) {
    throw new Error('Payload too large');
  }
  const trimmed = rawText.trim();
  if (!trimmed) {
    return {} as T;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error('Invalid JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid JSON');
  }
  return parsed as T;
}

export async function handleWorkerAccountRoutes(
  context: WorkerRequestContext
): Promise<Response | null> {
  const { request, env, ctx, pathname, method, services, nowMsFn } = context;

  const isAccountPath = pathname === '/api/account' || pathname.startsWith('/api/account/');
  if (!isAccountPath) {
    return null;
  }

  if (method !== 'OPTIONS' && !ACCOUNT_ROUTE_PATHS.has(pathname)) {
    return null;
  }

  const headers = new Headers();
  applyWorkerAuthSecurityHeaders(request, headers, env);

  if (method === 'OPTIONS') {
    return new Response(null, { status: 204, headers });
  }

  const licenseDeps = {
    firestore: services.firestore,
    env,
    nowMsFn,
    onPostCommitDeviceUnbindFcm: async (payload: {
      fcmToken: string | null;
      deviceId: string;
      eventId: string;
      eventType: 'license_unbound';
      licenseId: string;
      maskedKey: string;
      bindingVersion: number;
      initiatedBy: 'user';
      timestamp: string;
    }) => {
      await sendLicenseDeviceFcmNotification(payload, {
        firestore: services.firestore,
        env,
        fetchFn: context.customFetchFn,
        nowMsFn,
        licenseFcmTestSender: context.licenseFcmTestSender,
      });
    },
  };

  try {
    // 1. GET /api/account/dashboard
    if (pathname === '/api/account/dashboard') {
      if (method !== 'GET') {
        return writeError(headers, 405, `Method ${method} Not Allowed. Expected GET.`);
      }

      const authResult = await getAuthenticatedUserFromRequest(
        request,
        env,
        services.firestore,
        ctx,
        nowMsFn()
      );

      if (!authResult.authenticated || !authResult.user) {
        if (authResult.hadCookie && !authResult.storageUnavailable) {
          clearUserSessionCookie(request, headers, env);
        }
        return writeError(
          headers,
          401,
          'Authentication required to access your Zoya Voice Assistant account.',
          'UNAUTHENTICATED'
        );
      }

      const licenseSummary = await getUserOwnedLicenseSummary(
        {
          googleSub: authResult.user.googleSub,
          email: authResult.user.email,
          emailVerified: authResult.user.emailVerified,
        },
        licenseDeps
      );

      return writeJson(headers, 200, {
        success: true,
        user: {
          id: authResult.user.id,
          email: authResult.user.email,
          emailVerified: authResult.user.emailVerified,
          name: authResult.user.name,
          picture: authResult.user.picture,
          provider: authResult.user.provider,
          createdAt: authResult.user.createdAt,
          lastLoginAt: authResult.user.lastLoginAt,
        },
        licenseSummary,
      });
    }

    // 2. POST /api/account/license/reveal
    if (pathname === '/api/account/license/reveal') {
      if (method !== 'POST') {
        return writeError(headers, 405, `Method ${method} Not Allowed. Expected POST.`);
      }

      if (!verifySameOriginRequest(request, env, { requireOriginOrReferer: true })) {
        return writeError(
          headers,
          403,
          'Cross-origin requests are not permitted.',
          'CSRF_ORIGIN_MISMATCH'
        );
      }

      const revealLimit = checkWorkerRateLimit(request, {
        namespace: 'account_license_reveal',
        maxRequests: 15,
        windowMs: 60_000,
        nowMs: nowMsFn(),
      });
      applyWorkerRateLimitHeaders(headers, revealLimit);
      if (!revealLimit.allowed) {
        return writeError(
          headers,
          429,
          `Too many requests. Please wait ${revealLimit.retryAfterSeconds}s.`,
          'RATE_LIMITED'
        );
      }

      const authResult = await getAuthenticatedUserFromRequest(
        request,
        env,
        services.firestore,
        ctx,
        nowMsFn()
      );
      if (!authResult.authenticated || !authResult.user) {
        if (authResult.hadCookie && !authResult.storageUnavailable) {
          clearUserSessionCookie(request, headers, env);
        }
        return writeError(headers, 401, 'Authentication required.', 'UNAUTHENTICATED');
      }

      let body: { licenseId?: unknown } = {};
      try {
        body = await parseJsonBody<{ licenseId?: unknown }>(request);
      } catch (err) {
        return writeError(headers, 400, err instanceof Error ? err.message : 'Invalid JSON body.');
      }

      const licenseId = typeof body.licenseId === 'string' ? body.licenseId.trim() : '';
      if (!licenseId) {
        return writeError(headers, 400, 'License ID is required.');
      }

      const revealed = await revealLicenseKeyForUser(
        licenseId,
        {
          googleSub: authResult.user.googleSub,
          email: authResult.user.email,
          emailVerified: authResult.user.emailVerified,
        },
        licenseDeps
      );

      if (!revealed.success) {
        return writeError(
          headers,
          revealed.status,
          revealed.error || 'Unable to reveal license key.',
          revealed.code
        );
      }

      return writeJson(headers, 200, {
        success: true,
        licenseKey: revealed.licenseKey,
      });
    }

    // 3. POST /api/account/license/unbind
    if (pathname === '/api/account/license/unbind') {
      if (method !== 'POST') {
        return writeError(headers, 405, `Method ${method} Not Allowed. Expected POST.`);
      }

      if (!verifySameOriginRequest(request, env, { requireOriginOrReferer: true })) {
        return writeError(
          headers,
          403,
          'Cross-origin requests are not permitted.',
          'CSRF_ORIGIN_MISMATCH'
        );
      }

      const unbindLimit = checkWorkerRateLimit(request, {
        namespace: 'account_license_unbind',
        maxRequests: 10,
        windowMs: 60_000,
        nowMs: nowMsFn(),
      });
      applyWorkerRateLimitHeaders(headers, unbindLimit);
      if (!unbindLimit.allowed) {
        return writeError(
          headers,
          429,
          `Too many requests. Please wait ${unbindLimit.retryAfterSeconds}s.`,
          'RATE_LIMITED'
        );
      }

      const authResult = await getAuthenticatedUserFromRequest(
        request,
        env,
        services.firestore,
        ctx,
        nowMsFn()
      );
      if (!authResult.authenticated || !authResult.user) {
        if (authResult.hadCookie && !authResult.storageUnavailable) {
          clearUserSessionCookie(request, headers, env);
        }
        return writeError(headers, 401, 'Authentication required.', 'UNAUTHENTICATED');
      }

      let body: Record<string, unknown> = {};
      try {
        body = await parseJsonBody<Record<string, unknown>>(request);
      } catch (err) {
        return writeError(headers, 400, err instanceof Error ? err.message : 'Invalid JSON body.');
      }

      if (
        body &&
        (body.deviceId !== undefined ||
          body.deviceInfo !== undefined ||
          body.linkedDevice !== undefined ||
          body.deviceModel !== undefined)
      ) {
        return writeError(
          headers,
          400,
          'Client-supplied device identifiers are not accepted. The bound device identity is derived strictly from the trusted server license record.',
          'INVALID_REQUEST'
        );
      }

      let requestedLicenseId: string | undefined;
      if (body && body.licenseId !== undefined && body.licenseId !== null) {
        if (typeof body.licenseId !== 'string' || !body.licenseId.trim()) {
          return writeError(headers, 400, 'Invalid licenseId.', 'INVALID_REQUEST');
        }
        requestedLicenseId = body.licenseId.trim();
      }

      const unbindResult = await unbindLicenseDeviceForUser(
        requestedLicenseId,
        {
          googleSub: authResult.user.googleSub,
          email: authResult.user.email,
          emailVerified: authResult.user.emailVerified,
        },
        licenseDeps
      );

      if (!unbindResult.success) {
        return writeJson(headers, unbindResult.status, {
          success: false,
          error: unbindResult.error || 'Unable to unlink Android device.',
          code: unbindResult.code,
          ...(unbindResult.nextUnbindAvailableAt
            ? { nextUnbindAvailableAt: unbindResult.nextUnbindAvailableAt }
            : {}),
        });
      }

      return writeJson(headers, 200, {
        success: true,
        message: unbindResult.message,
        licenseSummary: unbindResult.licenseSummary,
      });
    }

    // 4. POST /api/account/license/logout
    if (pathname === '/api/account/license/logout') {
      if (method !== 'POST') {
        return writeError(headers, 405, `Method ${method} Not Allowed. Expected POST.`);
      }

      if (!verifySameOriginRequest(request, env, { requireOriginOrReferer: true })) {
        return writeError(
          headers,
          403,
          'Cross-origin requests are not permitted.',
          'CSRF_ORIGIN_MISMATCH'
        );
      }

      const logoutLimit = checkWorkerRateLimit(request, {
        namespace: 'account_license_logout',
        maxRequests: 15,
        windowMs: 60_000,
        nowMs: nowMsFn(),
      });
      applyWorkerRateLimitHeaders(headers, logoutLimit);
      if (!logoutLimit.allowed) {
        return writeError(
          headers,
          429,
          `Too many requests. Please wait ${logoutLimit.retryAfterSeconds}s.`,
          'RATE_LIMITED'
        );
      }

      const authResult = await getAuthenticatedUserFromRequest(
        request,
        env,
        services.firestore,
        ctx,
        nowMsFn()
      );
      if (!authResult.authenticated || !authResult.user) {
        if (authResult.hadCookie && !authResult.storageUnavailable) {
          clearUserSessionCookie(request, headers, env);
        }
        return writeError(headers, 401, 'Authentication required.', 'UNAUTHENTICATED');
      }

      let body: { licenseId?: unknown } = {};
      try {
        body = await parseJsonBody<{ licenseId?: unknown }>(request);
      } catch (err) {
        return writeError(headers, 400, err instanceof Error ? err.message : 'Invalid JSON body.');
      }

      const licenseId = typeof body.licenseId === 'string' ? body.licenseId.trim() : '';
      if (!licenseId) {
        return writeError(headers, 400, 'License ID is required.');
      }

      const loggedOut = await logoutLicenseForUser(
        licenseId,
        {
          googleSub: authResult.user.googleSub,
          email: authResult.user.email,
          emailVerified: authResult.user.emailVerified,
        },
        licenseDeps
      );

      if (!loggedOut.success) {
        return writeError(
          headers,
          loggedOut.status,
          loggedOut.error || 'Unable to log out license.',
          loggedOut.code
        );
      }

      await invalidateUserSessionFromRequest(request, headers, env, services.firestore);
      return writeJson(headers, 200, {
        success: true,
        loggedOut: true,
        deviceBindingPreserved: true,
        message:
          loggedOut.message ||
          'License logged out of your website session. Your Android device binding remains active.',
      });
    }
  } catch (err) {
    if (err instanceof WorkerLicenseStorageError) {
      return writeError(headers, 503, err.message, err.code);
    }
    if (err instanceof EntitlementSigningConfigurationError) {
      return writeError(headers, err.status, err.message, err.code);
    }
    throw err;
  }

  return null;
}

export async function handleWorkerLicenseRoutes(
  context: WorkerRequestContext
): Promise<Response | null> {
  const { request, env, pathname, method, services, nowMsFn } = context;

  const isLicensePath = pathname === '/api/licenses' || pathname.startsWith('/api/licenses/');
  if (!isLicensePath) {
    return null;
  }

  if (method !== 'OPTIONS' && !LICENSE_ROUTE_PATHS.has(pathname)) {
    return null;
  }

  const headers = new Headers();
  applyPublicLicenseCorsHeaders(headers);
  headers.set('Cache-Control', 'no-store, no-cache, must-revalidate');

  if (method === 'OPTIONS') {
    return new Response(null, { status: 204, headers });
  }

  const licenseDeps = {
    firestore: services.firestore,
    env,
    nowMsFn,
  };

  try {
    // 1. POST /api/licenses/activate
    if (pathname === '/api/licenses/activate') {
      if (method !== 'POST') {
        return writeError(headers, 405, `Method ${method} Not Allowed. Expected POST.`);
      }

      const rateLimit = checkWorkerRateLimit(request, {
        namespace: 'license_activate',
        maxRequests: 20,
        windowMs: 60_000,
        nowMs: nowMsFn(),
      });
      applyWorkerRateLimitHeaders(headers, rateLimit);

      if (!rateLimit.allowed) {
        return writeJson(headers, 429, {
          success: false,
          valid: false,
          status: 'rate_limited',
          code: 'RATE_LIMITED',
          error: `Too many license activation requests. Please wait ${rateLimit.retryAfterSeconds}s and try again.`,
        });
      }

      let body: Record<string, unknown> = {};
      try {
        body = await parseJsonBody<Record<string, unknown>>(request);
      } catch (err) {
        return writeJson(headers, 400, {
          success: false,
          valid: false,
          status: 'malformed',
          code: 'MALFORMED_KEY',
          error: err instanceof Error ? err.message : 'Invalid JSON body.',
        });
      }

      const result = await activateLicenseForAndroid(body, licenseDeps);
      const { httpStatus, ...payload } = result;
      return writeJson(headers, httpStatus, {
        success: result.valid,
        ...payload,
      });
    }

    // 2. POST /api/licenses/verify
    if (pathname === '/api/licenses/verify') {
      if (method !== 'POST') {
        return writeError(headers, 405, `Method ${method} Not Allowed. Expected POST.`);
      }

      const rateLimit = checkWorkerRateLimit(request, {
        namespace: 'license_verify',
        maxRequests: 30,
        windowMs: 60_000,
        nowMs: nowMsFn(),
      });
      applyWorkerRateLimitHeaders(headers, rateLimit);

      if (!rateLimit.allowed) {
        return writeJson(headers, 429, {
          success: false,
          valid: false,
          status: 'rate_limited',
          code: 'RATE_LIMITED',
          error: `Too many license verification requests. Please wait ${rateLimit.retryAfterSeconds}s and try again.`,
        });
      }

      let body: Record<string, unknown> = {};
      try {
        body = await parseJsonBody<Record<string, unknown>>(request);
      } catch (err) {
        return writeJson(headers, 400, {
          success: false,
          valid: false,
          status: 'malformed',
          code: 'MALFORMED_KEY',
          error: err instanceof Error ? err.message : 'Invalid JSON body.',
        });
      }

      const result = await verifyLicenseForAndroid(body, licenseDeps);
      const { httpStatus, ...payload } = result;
      return writeJson(headers, httpStatus, {
        success: result.valid,
        ...payload,
      });
    }

    // 3. POST /api/licenses/validate
    if (pathname === '/api/licenses/validate') {
      if (method !== 'POST') {
        return writeError(headers, 405, `Method ${method} Not Allowed. Expected POST.`);
      }

      const rateLimit = checkWorkerRateLimit(request, {
        namespace: 'license_validate',
        maxRequests: 20,
        windowMs: 60_000,
        nowMs: nowMsFn(),
      });
      applyWorkerRateLimitHeaders(headers, rateLimit);

      if (!rateLimit.allowed) {
        return writeJson(headers, 429, {
          success: false,
          valid: false,
          status: 'rate_limited',
          code: 'RATE_LIMITED',
          error: `Too many license validation requests. Please wait ${rateLimit.retryAfterSeconds}s and try again.`,
        });
      }

      let body: Record<string, unknown> = {};
      try {
        body = await parseJsonBody<Record<string, unknown>>(request);
      } catch (err) {
        return writeJson(headers, 400, {
          success: false,
          valid: false,
          status: 'malformed',
          code: 'MALFORMED_KEY',
          error: err instanceof Error ? err.message : 'Invalid JSON body.',
        });
      }

      const result = await validateLicenseForAndroid(body, licenseDeps);
      const { httpStatus, ...payload } = result;
      return writeJson(headers, httpStatus, {
        success: result.valid,
        ...payload,
      });
    }

    // 4. POST /api/licenses/fcm/register
    if (pathname === '/api/licenses/fcm/register') {
      if (method !== 'POST') {
        return writeError(headers, 405, `Method ${method} Not Allowed. Expected POST.`);
      }

      const rateLimit = checkWorkerRateLimit(request, {
        namespace: 'license_fcm_register',
        maxRequests: 20,
        windowMs: 60_000,
        nowMs: nowMsFn(),
      });
      applyWorkerRateLimitHeaders(headers, rateLimit);

      if (!rateLimit.allowed) {
        return writeJson(headers, 429, {
          success: false,
          code: 'RATE_LIMITED',
          error: `Too many FCM registration requests. Please wait ${rateLimit.retryAfterSeconds}s and try again.`,
        });
      }

      let body: Record<string, unknown> = {};
      try {
        body = await parseJsonBody<Record<string, unknown>>(request);
      } catch (err) {
        return writeJson(headers, 400, {
          success: false,
          code: 'MALFORMED_KEY',
          error: err instanceof Error ? err.message : 'Invalid JSON body.',
        });
      }

      const result = await registerLicenseDeviceFcmToken(body, licenseDeps);
      const { httpStatus, ...payload } = result;
      return writeJson(headers, httpStatus, payload);
    }

    // 5. GET /api/licenses/jwks
    if (pathname === '/api/licenses/jwks') {
      if (method !== 'GET') {
        return writeError(headers, 405, `Method ${method} Not Allowed. Expected GET.`);
      }

      const rateLimit = checkWorkerRateLimit(request, {
        namespace: 'license_jwks',
        maxRequests: 60,
        windowMs: 60_000,
        nowMs: nowMsFn(),
      });
      applyWorkerRateLimitHeaders(headers, rateLimit);

      if (!rateLimit.allowed) {
        return writeJson(headers, 429, {
          success: false,
          code: 'RATE_LIMITED',
          error: `Too many JWKS requests. Please wait ${rateLimit.retryAfterSeconds}s and try again.`,
        });
      }

      const jwks = await getEntitlementPublicJwks(env);
      return writeJson(
        headers,
        200,
        jwks,
        'public, max-age=300, stale-while-revalidate=60'
      );
    }
  } catch (err) {
    if (err instanceof EntitlementSigningConfigurationError) {
      return writeError(headers, err.status, err.message, err.code);
    }
    if (err instanceof WorkerLicenseStorageError) {
      return writeError(headers, 503, err.message, err.code);
    }
    throw err;
  }

  return null;
}
