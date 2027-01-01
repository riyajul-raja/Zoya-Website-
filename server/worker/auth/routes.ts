/**
 * Cloudflare Worker handlers for user authentication & session routes:
 * - GET  /api/auth/google/start
 * - GET  /api/auth/google/callback
 * - GET  /api/auth/session
 * - POST /api/auth/logout
 * - OPTIONS /api/auth/*
 */

import { applyWorkerRateLimitHeaders, checkWorkerRateLimit } from '../rateLimit';
import type { WorkerRequestContext } from '../types';
import { timingSafeStringEqual, unsealOAuthTransaction, verifyGoogleIdToken } from './crypto';
import {
  DEFAULT_OAUTH_RETURN_TO,
  OAUTH_TX_COOKIE_NAME,
  WorkerUserAuthConfigError,
  WorkerUserAuthStorageError,
  applyWorkerAuthSecurityHeaders,
  buildOAuthErrorRedirectUrl,
  buildPopupCallbackHtml,
  clearOAuthTxCookie,
  clearUserSessionCookie,
  createGoogleAuthorizationStart,
  createUserSession,
  exchangeGoogleAuthorizationCode,
  getAuthenticatedUserFromRequest,
  getGoogleOAuthConfig,
  getGoogleOAuthConfigStatus,
  invalidateUserSessionFromRequest,
  parseRequestCookies,
  sanitizeOAuthReturnTo,
  setOAuthTxCookie,
  setUserSessionCookie,
  upsertGoogleUser,
  verifySameOriginRequest,
} from './userAuth';

function authJson(
  headers: Headers,
  status: number,
  body: unknown
): Response {
  headers.set('Content-Type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(body), {
    status,
    headers,
  });
}

function authError(
  headers: Headers,
  status: number,
  message: string,
  code?: string
): Response {
  return authJson(headers, status, {
    success: false,
    ...(code ? { code } : status === 503 ? { code: 'STORAGE_UNAVAILABLE' } : {}),
    error: message,
  });
}

function authRedirect(headers: Headers, location: string): Response {
  headers.set('Location', location);
  return new Response(null, {
    status: 302,
    headers,
  });
}

const AUTH_ROUTE_PATHS = new Set([
  '/api/auth/google/start',
  '/api/auth/google/callback',
  '/api/auth/session',
  '/api/auth/logout',
]);

export async function handleWorkerAuthRoutes(
  context: WorkerRequestContext
): Promise<Response | null> {
  const { request, env, ctx, url, pathname, method, services, fetchFn, nowMsFn } = context;

  const isAuthPath = pathname === '/api/auth' || pathname.startsWith('/api/auth/');
  if (!isAuthPath) {
    return null;
  }

  // Only handle the 4 migrated Phase 1C user auth/session routes;
  // leave any unmigrated routes returning 404.
  if (method !== 'OPTIONS' && !AUTH_ROUTE_PATHS.has(pathname)) {
    return null;
  }

  const headers = new Headers();
  applyWorkerAuthSecurityHeaders(request, headers, env);

  if (method === 'OPTIONS') {
    return new Response(null, { status: 204, headers });
  }

  // 1. GET /api/auth/google/start
  if (pathname === '/api/auth/google/start') {
    if (method !== 'GET') {
      return authError(headers, 405, `Method ${method} Not Allowed. Expected GET.`);
    }

    const startLimit = checkWorkerRateLimit(request, {
      namespace: 'google_oauth_start',
      maxRequests: 30,
      windowMs: 60_000,
      nowMs: nowMsFn(),
    });
    applyWorkerRateLimitHeaders(headers, startLimit);
    if (!startLimit.allowed) {
      return authError(
        headers,
        429,
        `Too many sign-in attempts. Please wait ${startLimit.retryAfterSeconds}s.`,
        'RATE_LIMITED'
      );
    }

    const rawMode = (url.searchParams.get('mode') || 'redirect').trim().toLowerCase();
    const mode: 'redirect' | 'popup' = rawMode === 'popup' ? 'popup' : 'redirect';
    const formatJson = url.searchParams.get('format') === 'json';
    const returnTo = sanitizeOAuthReturnTo(url.searchParams.get('returnTo'));

    try {
      const { authorizationUrl, sealedTxCookie } = await createGoogleAuthorizationStart(
        request,
        mode,
        env,
        nowMsFn(),
        returnTo
      );
      setOAuthTxCookie(request, headers, sealedTxCookie, mode, env);

      if (formatJson) {
        return authJson(headers, 200, {
          success: true,
          mode,
          authorizationUrl,
        });
      }

      return authRedirect(headers, authorizationUrl);
    } catch (err) {
      if (err instanceof WorkerUserAuthConfigError) {
        if (formatJson) {
          return authError(headers, 503, err.message, err.code);
        }
        return authRedirect(headers, '/?auth_error=oauth_not_configured');
      }
      throw err;
    }
  }

  // 2. GET /api/auth/google/callback
  if (pathname === '/api/auth/google/callback') {
    if (method !== 'GET') {
      return authError(headers, 405, `Method ${method} Not Allowed. Expected GET.`);
    }

    const callbackLimit = checkWorkerRateLimit(request, {
      namespace: 'google_oauth_callback',
      maxRequests: 30,
      windowMs: 60_000,
      nowMs: nowMsFn(),
    });
    applyWorkerRateLimitHeaders(headers, callbackLimit);
    if (!callbackLimit.allowed) {
      return authError(
        headers,
        429,
        'Too many authentication callbacks. Please try again shortly.',
        'RATE_LIMITED'
      );
    }

    // Always clear one-time OAuth transaction cookie immediately
    clearOAuthTxCookie(request, headers, env);

    const respondCallbackResult = (
      mode: 'redirect' | 'popup',
      success: boolean,
      errorCode?: string,
      returnTo?: string | null
    ): Response => {
      const safeReturnTo = sanitizeOAuthReturnTo(returnTo);
      if (mode === 'popup') {
        headers.set('Content-Type', 'text/html; charset=utf-8');
        return new Response(
          buildPopupCallbackHtml({ success, errorCode, returnTo: safeReturnTo }),
          {
            status: 200,
            headers,
          }
        );
      }
      return authRedirect(
        headers,
        success
          ? safeReturnTo || DEFAULT_OAUTH_RETURN_TO
          : buildOAuthErrorRedirectUrl(errorCode, safeReturnTo)
      );
    };

    let config;
    try {
      config = getGoogleOAuthConfig(env);
    } catch {
      return respondCallbackResult('redirect', false, 'oauth_not_configured');
    }

    const cookies = parseRequestCookies(request);
    const rawTxCookie = (cookies[OAUTH_TX_COOKIE_NAME] || '').trim();
    const tx = rawTxCookie
      ? await unsealOAuthTransaction(rawTxCookie, config.sessionSecret, nowMsFn())
      : null;
    const mode: 'redirect' | 'popup' = tx?.mode === 'popup' ? 'popup' : 'redirect';
    const txReturnTo = sanitizeOAuthReturnTo(tx?.returnTo);

    const oauthError = (url.searchParams.get('error') || '').trim();
    if (oauthError) {
      const safeCode = oauthError === 'access_denied' ? 'access_denied' : 'google_error';
      return respondCallbackResult(mode, false, safeCode, txReturnTo);
    }

    const code = (url.searchParams.get('code') || '').trim();
    const returnedState = (url.searchParams.get('state') || '').trim();

    if (!rawTxCookie) {
      const existingAuth = await getAuthenticatedUserFromRequest(
        request,
        env,
        services.firestore,
        ctx,
        nowMsFn()
      );
      if (existingAuth.authenticated && existingAuth.user) {
        return respondCallbackResult(mode, true);
      }
      return respondCallbackResult(mode, false, 'invalid_state');
    }

    if (!tx || !code || !returnedState || !timingSafeStringEqual(tx.state, returnedState)) {
      return respondCallbackResult(mode, false, 'invalid_state', txReturnTo);
    }

    try {
      const { idToken } = await exchangeGoogleAuthorizationCode(
        {
          code,
          codeVerifier: tx.codeVerifier,
          redirectUri: tx.redirectUri,
          clientId: config.clientId,
          clientSecret: config.clientSecret,
        },
        { fetchFn }
      );

      const verifiedIdentity = await verifyGoogleIdToken(idToken, config.clientId, tx.nonce, {
        fetchFn,
        nowMs: nowMsFn(),
      });

      const savedUser = await upsertGoogleUser(services.firestore, verifiedIdentity, nowMsFn());
      const { signedCookie } = await createUserSession(
        services.firestore,
        savedUser,
        request,
        config.sessionSecret,
        nowMsFn()
      );
      setUserSessionCookie(request, headers, signedCookie, env);

      return respondCallbackResult(mode, true, undefined, txReturnTo);
    } catch (err) {
      console.error('Google OAuth callback failed:', err instanceof Error ? err.message : err);
      const errCode =
        err instanceof WorkerUserAuthStorageError ? 'storage_unavailable' : 'verification_failed';
      return respondCallbackResult(mode, false, errCode, txReturnTo);
    }
  }

  // 3. GET /api/auth/session
  if (pathname === '/api/auth/session') {
    if (method !== 'GET') {
      return authError(headers, 405, `Method ${method} Not Allowed. Expected GET.`);
    }

    const oauthStatus = getGoogleOAuthConfigStatus(env);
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
      return authJson(headers, 200, {
        authenticated: false,
        user: null,
        oauthConfigured: oauthStatus.configured,
      });
    }

    return authJson(headers, 200, {
      authenticated: true,
      oauthConfigured: oauthStatus.configured,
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
    });
  }

  // 4. POST /api/auth/logout
  if (pathname === '/api/auth/logout') {
    if (method !== 'POST') {
      return authError(headers, 405, `Method ${method} Not Allowed. Expected POST.`);
    }

    if (!verifySameOriginRequest(request, env, { requireOriginOrReferer: true })) {
      return authError(
        headers,
        403,
        'Cross-origin logout requests are not permitted.',
        'CSRF_ORIGIN_MISMATCH'
      );
    }

    await invalidateUserSessionFromRequest(request, headers, env, services.firestore);
    return authJson(headers, 200, {
      success: true,
      message: 'Signed out successfully.',
    });
  }

  return null;
}
