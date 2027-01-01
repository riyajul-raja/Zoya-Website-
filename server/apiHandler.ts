import type { IncomingMessage, ServerResponse } from 'http';
import crypto from 'crypto';
import path from 'path';
import {
  getAllReleases,
  getLatestPublishedRelease,
  getReleaseById,
  saveRelease,
  updateReleaseNotificationMetadata,
  updateReleaseGitHubMetadata,
  deleteRelease,
  deleteStoredChunks,
  storeApkBuffer,
  storeApkChunk,
  verifyStoredChunks,
  verifyAndAssembleStoredChunks,
  getUploadedChunkIndices,
  hasApkBinary,
  resolveReleaseBinaryVerified,
  getApkBuffer,
  formatBytes,
  isValidApkHeader,
  APK_CHUNK_SIZE,
  ReleaseMetadata,
  ReleaseManifest,
} from './storage';
import {
  GitHubReleasesError,
  uploadAndVerifyGitHubDraftReleaseAsset,
  finalizeGitHubReleasePublication,
  revertGitHubReleaseToDraft,
  resolveGitHubAssetRedirectUrl,
  verifyGitHubReleasesConnectionReadOnly,
} from './githubReleases';
import {
  parseApkBuffer,
  OFFICIAL_ZOYA_PACKAGE,
} from './apkParser';
import {
  AdminAuthConfigurationError,
  authenticateAdmin,
  authenticateAdminPin,
  createToken,
  verifyToken,
  extractAuthToken,
  extractAuthTokenDetails,
  getAdminPin,
  getJwtSecret,
} from './auth';
import {
  sendReleasePushNotification,
  sendManualPushNotification,
  validateAndSanitizeManualNotification,
  registerFcmDeviceToken,
  getFcmStatus,
} from './fcm';
import {
  getAllLicenses,
  getLicenseById,
  computeLicenseStats,
  createLifetimeLicense,
  rebindLicenseDeviceByAdmin,
  revokeLicense,
  revealLicenseKeyByAdmin,
  activateLicenseForAndroid,
  verifyLicenseForAndroid,
  validateLicenseForAndroid,
  getUserOwnedLicenseSummary,
  revealLicenseKeyForUser,
  unbindLicenseDeviceForUser,
  logoutLicenseForUser,
  restoreOwnerDeviceBindingByAdmin,
  registerLicenseDeviceFcmToken,
  sanitizeLicenseForResponse,
  LicenseStorageError,
} from './licenses';
import {
  getEntitlementPublicJwks,
  EntitlementSigningConfigurationError,
} from './entitlementSigning';
import {
  checkRateLimit,
  applyRateLimitHeaders,
} from './rateLimit';
import {
  DEFAULT_OAUTH_RETURN_TO,
  OAUTH_TX_COOKIE_NAME,
  UserAuthConfigError,
  UserAuthStorageError,
  applyAuthSecurityHeaders,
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
  isHttpsRequest,
  parseCookies,
  resolveRequestOrigin,
  sanitizeOAuthReturnTo,
  setOAuthTxCookie,
  setUserSessionCookie,
  timingSafeStringEqual,
  unsealOAuthTransaction,
  upsertGoogleUser,
  verifyGoogleIdToken,
  verifySameOriginRequest,
} from './userAuth';

function applyAdminSecurityHeaders(req: IncomingMessage, res: ServerResponse): void {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Vary', 'Origin, Cookie');

  const expectedOrigin = resolveRequestOrigin(req).replace(/\/+$/, '');
  const reqOrigin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
  if (reqOrigin && reqOrigin.replace(/\/+$/, '') === expectedOrigin) {
    res.setHeader('Access-Control-Allow-Origin', reqOrigin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, x-filename, Accept, X-Requested-With'
    );
  }
}

function buildAdminSessionCookie(
  req: IncomingMessage,
  tokenValue: string,
  maxAgeSeconds: number
): string {
  const isSecure =
    isHttpsRequest(req) || process.env.NODE_ENV === 'production';
  const parts = [
    `zoya_admin_token=${tokenValue}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (isSecure) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export const PUBLIC_RELEASE_CACHE_CONTROL =
  'public, max-age=30, s-maxage=60, stale-while-revalidate=120';

export function sendJson(
  res: ServerResponse,
  status: number,
  data: unknown,
  cacheControl = 'no-store, no-cache, must-revalidate'
) {
  if (res.writableEnded || res.headersSent) {
    return;
  }
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', cacheControl);
  res.end(JSON.stringify(data));
}

/**
 * Strips internal storage, GitHub asset, and notification implementation fields from public release responses
 * while preserving all public metadata used by the website UI.
 */
function sanitizePublicReleaseForResponse(
  release: ReleaseMetadata,
  binaryVerified: boolean
): Omit<
  ReleaseMetadata,
  | 'storageKey'
  | 'storagePath'
  | 'chunkCount'
  | 'notificationSentAt'
  | 'notificationMessageId'
  | 'githubReleaseId'
  | 'githubAssetId'
  | 'githubTagName'
  | 'githubDownloadUrl'
  | 'storageBackend'
> {
  const {
    storageKey: _storageKey,
    storagePath: _storagePath,
    chunkCount: _chunkCount,
    notificationSentAt: _notificationSentAt,
    notificationMessageId: _notificationMessageId,
    githubReleaseId: _githubReleaseId,
    githubAssetId: _githubAssetId,
    githubTagName: _githubTagName,
    githubDownloadUrl: _githubDownloadUrl,
    storageBackend: _storageBackend,
    ...publicFields
  } = release;

  return {
    ...publicFields,
    binaryVerified,
  };
}

// Tracks in-flight POST /api/admin/publish operations per draftId to prevent concurrent duplicate publication
const inFlightPublishDraftIds = new Set<string>();

export function sendError(res: ServerResponse, status: number, message: string, code?: string) {
  sendJson(res, status, {
    success: false,
    ...(code ? { code } : status === 503 ? { code: 'STORAGE_UNAVAILABLE' } : {}),
    error: message,
  });
}

async function parseJsonBody<T>(req: IncomingMessage): Promise<T> {
  const anyReq = req as any;

  // 1. If body has already been parsed by Express / body-parser middleware
  if (anyReq.body !== undefined && anyReq.body !== null) {
    if (Buffer.isBuffer(anyReq.body) || anyReq.body instanceof Uint8Array) {
      try {
        const text = Buffer.from(anyReq.body).toString('utf-8').trim();
        return (text ? JSON.parse(text) : {}) as T;
      } catch {
        throw new Error('Invalid JSON');
      }
    }
    if (typeof anyReq.body === 'string') {
      try {
        const trimmed = anyReq.body.trim();
        return (trimmed ? JSON.parse(trimmed) : {}) as T;
      } catch {
        throw new Error('Invalid JSON');
      }
    }
    if (typeof anyReq.body === 'object') {
      return anyReq.body as T;
    }
  }

  // 2. If the stream already ended and no body was attached
  if (anyReq.readableEnded) {
    return {} as T;
  }

  // 3. Otherwise read from stream with safety timeout so it never hangs
  return new Promise<T>((resolve, reject) => {
    let body = '';
    let done = false;

    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        try {
          const parsed = body.trim() ? JSON.parse(body) : {};
          resolve(parsed as T);
        } catch {
          resolve({} as T);
        }
      }
    }, 2500);

    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 5 * 1024 * 1024) {
        done = true;
        clearTimeout(timer);
        reject(new Error('Request body too large (max 5MB)'));
      }
    });

    req.on('end', () => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        try {
          const parsed = body.trim() ? JSON.parse(body) : {};
          resolve(parsed as T);
        } catch {
          reject(new Error('Invalid JSON'));
        }
      }
    });

    req.on('error', (err) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        reject(err);
      }
    });
  });
}

async function readBinaryBody(req: IncomingMessage): Promise<Buffer> {
  const anyReq = req as any;

  // 1. Check if Express / middleware already buffered the body
  if (Buffer.isBuffer(anyReq.body)) {
    return anyReq.body;
  }
  if (anyReq.body instanceof Uint8Array) {
    return Buffer.from(anyReq.body);
  }
  if (anyReq.rawBody && Buffer.isBuffer(anyReq.rawBody)) {
    return anyReq.rawBody;
  }
  if (typeof anyReq.body === 'string') {
    return Buffer.from(anyReq.body, 'binary');
  }

  if (anyReq.readableEnded) {
    return Buffer.alloc(0);
  }

  // 2. Stream binary chunks with safety timeout
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalSize = 0;
    const MAX_SIZE = 150 * 1024 * 1024; // 150MB max APK size
    let done = false;

    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        reject(new Error('Binary upload stream timed out while reading request body.'));
      }
    }, 25000);

    req.on('data', (chunk: Buffer) => {
      totalSize += chunk.length;
      if (totalSize > MAX_SIZE) {
        done = true;
        clearTimeout(timer);
        reject(new Error('File exceeds maximum allowable size (150MB)'));
        return;
      }
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });

    req.on('end', () => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve(Buffer.concat(chunks));
      }
    });

    req.on('error', (err) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        reject(err);
      }
    });
  });
}

export async function handleApiRequest(
  req: IncomingMessage,
  res: ServerResponse,
  explicitRoute?: string
): Promise<boolean> {
  const url = req.url || '';
  const parsedUrl = new URL(url, 'http://localhost:3000');
  const rawReqPath = parsedUrl.pathname.replace(/\/+$/, '') || '/';
  const rewrittenRoute = (parsedUrl.searchParams.get('__route') || '').trim();

  let pathname: string;
  if (rewrittenRoute) {
    pathname = rewrittenRoute;
  } else if (
    rawReqPath === '/api/admin/notify' ||
    rawReqPath === '/admin/notify' ||
    parsedUrl.searchParams.get('action') === 'notify'
  ) {
    pathname = '/api/admin/notify';
  } else if (
    rawReqPath === '/api/admin/licenses' ||
    rawReqPath === '/admin/licenses' ||
    rawReqPath.startsWith('/api/admin/licenses/') ||
    rawReqPath.startsWith('/admin/licenses/')
  ) {
    pathname = rawReqPath;
  } else if (
    rawReqPath === '/api/licenses/validate' ||
    rawReqPath === '/licenses/validate'
  ) {
    pathname = '/api/licenses/validate';
  } else if (
    rawReqPath === '/api/licenses/activate' ||
    rawReqPath === '/licenses/activate'
  ) {
    pathname = '/api/licenses/activate';
  } else if (
    rawReqPath === '/api/licenses/verify' ||
    rawReqPath === '/licenses/verify'
  ) {
    pathname = '/api/licenses/verify';
  } else if (
    rawReqPath === '/api/licenses/jwks' ||
    rawReqPath === '/licenses/jwks'
  ) {
    pathname = '/api/licenses/jwks';
  } else {
    pathname = explicitRoute || parsedUrl.pathname;
  }

  // Ensure leading /api if missing from proxy/rewrites
  if (!pathname.startsWith('/api/')) {
    pathname = `/api${pathname.startsWith('/') ? pathname : '/' + pathname}`;
  }

  // Strip trailing slashes (e.g. /api/admin/login/ -> /api/admin/login)
  pathname = pathname.replace(/\/+$/, '') || '/';
  const method = req.method?.toUpperCase() || 'GET';

  const isUserAuthOrAccountRoute =
    pathname.startsWith('/api/auth/') || pathname.startsWith('/api/account/');
  const isAdminRoute = pathname.startsWith('/api/admin/');

  if (isUserAuthOrAccountRoute) {
    // Strict no-store + same-origin credentials security headers (never wildcard CORS)
    applyAuthSecurityHeaders(req, res);

    if (method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return true;
    }
  } else if (isAdminRoute) {
    // Restrict Admin API CORS strictly to legitimate same-origin website requests (never wildcard '*')
    applyAdminSecurityHeaders(req, res);

    if (method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return true;
    }
  } else {
    // CORS headers for public Android / release API endpoints
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-filename, Accept, X-Requested-With');

    if (method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return true;
    }
  }

  try {
    // ----------------------------------------------------
    // USER GOOGLE OAUTH 2.0 / OIDC & ACCOUNT DASHBOARD ENDPOINTS
    // ----------------------------------------------------

    if (isUserAuthOrAccountRoute) {
      // 1. GET /api/auth/google/start
      if (pathname === '/api/auth/google/start') {
        if (method !== 'GET') {
          sendError(res, 405, `Method ${method} Not Allowed. Expected GET.`);
          return true;
        }

        const startLimit = checkRateLimit(req, {
          namespace: 'google_oauth_start',
          maxRequests: 30,
          windowMs: 60_000,
        });
        applyRateLimitHeaders(res, startLimit);
        if (!startLimit.allowed) {
          sendError(res, 429, `Too many sign-in attempts. Please wait ${startLimit.retryAfterSeconds}s.`, 'RATE_LIMITED');
          return true;
        }

        const rawMode = (parsedUrl.searchParams.get('mode') || 'redirect').trim().toLowerCase();
        const mode: 'redirect' | 'popup' = rawMode === 'popup' ? 'popup' : 'redirect';
        const formatJson = parsedUrl.searchParams.get('format') === 'json';
        const returnTo = sanitizeOAuthReturnTo(parsedUrl.searchParams.get('returnTo'));

        try {
          const { authorizationUrl, sealedTxCookie } = createGoogleAuthorizationStart(
            req,
            mode,
            returnTo
          );
          setOAuthTxCookie(req, res, sealedTxCookie, mode);

          if (formatJson) {
            sendJson(res, 200, {
              success: true,
              mode,
              authorizationUrl,
            });
            return true;
          }

          res.statusCode = 302;
          res.setHeader('Location', authorizationUrl);
          res.end();
          return true;
        } catch (err) {
          if (err instanceof UserAuthConfigError) {
            if (formatJson) {
              sendError(res, 503, err.message, err.code);
              return true;
            }
            res.statusCode = 302;
            res.setHeader('Location', '/?auth_error=oauth_not_configured');
            res.end();
            return true;
          }
          throw err;
        }
      }

      // 2. GET /api/auth/google/callback
      if (pathname === '/api/auth/google/callback') {
        if (method !== 'GET') {
          sendError(res, 405, `Method ${method} Not Allowed. Expected GET.`);
          return true;
        }

        const callbackLimit = checkRateLimit(req, {
          namespace: 'google_oauth_callback',
          maxRequests: 30,
          windowMs: 60_000,
        });
        applyRateLimitHeaders(res, callbackLimit);
        if (!callbackLimit.allowed) {
          sendError(res, 429, 'Too many authentication callbacks. Please try again shortly.', 'RATE_LIMITED');
          return true;
        }

        // Always clear one-time OAuth transaction cookie immediately
        clearOAuthTxCookie(req, res);

        const respondCallbackResult = (
          mode: 'redirect' | 'popup',
          success: boolean,
          errorCode?: string,
          returnTo?: string | null
        ) => {
          const safeReturnTo = sanitizeOAuthReturnTo(returnTo);
          if (mode === 'popup') {
            res.statusCode = 200;
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.end(buildPopupCallbackHtml({ success, errorCode, returnTo: safeReturnTo }));
            return;
          }
          res.statusCode = 302;
          res.setHeader(
            'Location',
            success
              ? safeReturnTo || DEFAULT_OAUTH_RETURN_TO
              : buildOAuthErrorRedirectUrl(errorCode, safeReturnTo)
          );
          res.end();
        };

        let config;
        try {
          config = getGoogleOAuthConfig();
        } catch {
          respondCallbackResult('redirect', false, 'oauth_not_configured');
          return true;
        }

        const cookies = parseCookies(req.headers);
        const rawTxCookie = (cookies[OAUTH_TX_COOKIE_NAME] || '').trim();
        const tx = rawTxCookie
          ? unsealOAuthTransaction(rawTxCookie, config.sessionSecret)
          : null;
        const mode: 'redirect' | 'popup' = tx?.mode === 'popup' ? 'popup' : 'redirect';
        const txReturnTo = sanitizeOAuthReturnTo(tx?.returnTo);

        const oauthError = (parsedUrl.searchParams.get('error') || '').trim();
        if (oauthError) {
          const safeCode = oauthError === 'access_denied' ? 'access_denied' : 'google_error';
          respondCallbackResult(mode, false, safeCode, txReturnTo);
          return true;
        }

        const code = (parsedUrl.searchParams.get('code') || '').trim();
        const returnedState = (parsedUrl.searchParams.get('state') || '').trim();

        if (!rawTxCookie) {
          // Missing one-time OAuth transaction cookie (e.g., already consumed on an earlier
          // callback invocation). Only when no tx cookie exists, check if a valid server-verified
          // session is already active and treat the login as already completed.
          const existingAuth = await getAuthenticatedUserFromRequest(req);
          if (existingAuth.authenticated && existingAuth.user) {
            respondCallbackResult(mode, true);
            return true;
          }
          respondCallbackResult(mode, false, 'invalid_state');
          return true;
        }

        if (!tx || !code || !returnedState || !timingSafeStringEqual(tx.state, returnedState)) {
          respondCallbackResult(mode, false, 'invalid_state', txReturnTo);
          return true;
        }

        try {
          const { idToken } = await exchangeGoogleAuthorizationCode({
            code,
            codeVerifier: tx.codeVerifier,
            redirectUri: tx.redirectUri,
            clientId: config.clientId,
            clientSecret: config.clientSecret,
          });

          const verifiedIdentity = await verifyGoogleIdToken(
            idToken,
            config.clientId,
            tx.nonce
          );

          const savedUser = await upsertGoogleUser(verifiedIdentity);
          const { signedCookie } = await createUserSession(savedUser, req, config.sessionSecret);
          setUserSessionCookie(req, res, signedCookie);

          respondCallbackResult(mode, true, undefined, txReturnTo);
          return true;
        } catch (err) {
          console.error('Google OAuth callback failed:', err instanceof Error ? err.message : err);
          const errCode = err instanceof UserAuthStorageError ? 'storage_unavailable' : 'verification_failed';
          respondCallbackResult(mode, false, errCode, txReturnTo);
          return true;
        }
      }

      // 3. GET /api/auth/session
      if (pathname === '/api/auth/session') {
        if (method !== 'GET') {
          sendError(res, 405, `Method ${method} Not Allowed. Expected GET.`);
          return true;
        }

        const oauthStatus = getGoogleOAuthConfigStatus();
        const authResult = await getAuthenticatedUserFromRequest(req);

        if (!authResult.authenticated || !authResult.user) {
          if (authResult.hadCookie && !authResult.storageUnavailable) {
            clearUserSessionCookie(req, res);
          }
          sendJson(res, 200, {
            authenticated: false,
            user: null,
            oauthConfigured: oauthStatus.configured,
          });
          return true;
        }

        sendJson(res, 200, {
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
        return true;
      }

      // 4. POST /api/auth/logout
      if (pathname === '/api/auth/logout') {
        if (method !== 'POST') {
          sendError(res, 405, `Method ${method} Not Allowed. Expected POST.`);
          return true;
        }

        if (!verifySameOriginRequest(req)) {
          sendError(res, 403, 'Cross-origin logout requests are not permitted.', 'CSRF_ORIGIN_MISMATCH');
          return true;
        }

        await invalidateUserSessionFromRequest(req, res);
        sendJson(res, 200, {
          success: true,
          message: 'Signed out successfully.',
        });
        return true;
      }

      // 5. GET /api/account/dashboard (Protected user endpoint)
      if (pathname === '/api/account/dashboard') {
        if (method !== 'GET') {
          sendError(res, 405, `Method ${method} Not Allowed. Expected GET.`);
          return true;
        }

        const authResult = await getAuthenticatedUserFromRequest(req);
        if (!authResult.authenticated || !authResult.user) {
          if (authResult.hadCookie && !authResult.storageUnavailable) {
            clearUserSessionCookie(req, res);
          }
          sendError(res, 401, 'Authentication required to access your Zoya Voice Assistant account.', 'UNAUTHENTICATED');
          return true;
        }

        const licenseSummary = await getUserOwnedLicenseSummary({
          googleSub: authResult.user.googleSub,
          email: authResult.user.email,
          emailVerified: authResult.user.emailVerified,
        });

        sendJson(res, 200, {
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
        return true;
      }

      // 6. POST /api/account/license/reveal (Protected owner-only key reveal)
      if (pathname === '/api/account/license/reveal') {
        if (method !== 'POST') {
          sendError(res, 405, `Method ${method} Not Allowed. Expected POST.`);
          return true;
        }

        if (!verifySameOriginRequest(req)) {
          sendError(res, 403, 'Cross-origin requests are not permitted.', 'CSRF_ORIGIN_MISMATCH');
          return true;
        }

        const revealLimit = checkRateLimit(req, {
          namespace: 'account_license_reveal',
          maxRequests: 15,
          windowMs: 60_000,
        });
        applyRateLimitHeaders(res, revealLimit);
        if (!revealLimit.allowed) {
          sendError(res, 429, `Too many requests. Please wait ${revealLimit.retryAfterSeconds}s.`, 'RATE_LIMITED');
          return true;
        }

        const authResult = await getAuthenticatedUserFromRequest(req);
        if (!authResult.authenticated || !authResult.user) {
          if (authResult.hadCookie && !authResult.storageUnavailable) {
            clearUserSessionCookie(req, res);
          }
          sendError(res, 401, 'Authentication required.', 'UNAUTHENTICATED');
          return true;
        }

        let body: { licenseId?: unknown } = {};
        try {
          body = await parseJsonBody<{ licenseId?: unknown }>(req);
        } catch (err) {
          sendError(res, 400, err instanceof Error ? err.message : 'Invalid JSON body.');
          return true;
        }

        const licenseId = typeof body.licenseId === 'string' ? body.licenseId.trim() : '';
        if (!licenseId) {
          sendError(res, 400, 'License ID is required.');
          return true;
        }

        const revealed = await revealLicenseKeyForUser(licenseId, {
          googleSub: authResult.user.googleSub,
          email: authResult.user.email,
          emailVerified: authResult.user.emailVerified,
        });

        if (!revealed.success) {
          sendError(res, revealed.status, revealed.error || 'Unable to reveal license key.', revealed.code);
          return true;
        }

        sendJson(res, 200, {
          success: true,
          licenseKey: revealed.licenseKey,
        });
        return true;
      }

      // 7. POST /api/account/license/unbind (Protected owner-only self-service Android device unlink)
      if (pathname === '/api/account/license/unbind') {
        if (method !== 'POST') {
          sendError(res, 405, `Method ${method} Not Allowed. Expected POST.`);
          return true;
        }

        if (!verifySameOriginRequest(req)) {
          sendError(res, 403, 'Cross-origin requests are not permitted.', 'CSRF_ORIGIN_MISMATCH');
          return true;
        }

        const unbindLimit = checkRateLimit(req, {
          namespace: 'account_license_unbind',
          maxRequests: 10,
          windowMs: 60_000,
        });
        applyRateLimitHeaders(res, unbindLimit);
        if (!unbindLimit.allowed) {
          sendError(res, 429, `Too many requests. Please wait ${unbindLimit.retryAfterSeconds}s.`, 'RATE_LIMITED');
          return true;
        }

        const authResult = await getAuthenticatedUserFromRequest(req);
        if (!authResult.authenticated || !authResult.user) {
          if (authResult.hadCookie && !authResult.storageUnavailable) {
            clearUserSessionCookie(req, res);
          }
          sendError(res, 401, 'Authentication required.', 'UNAUTHENTICATED');
          return true;
        }

        let body: Record<string, unknown> = {};
        try {
          body = await parseJsonBody<Record<string, unknown>>(req);
        } catch (err) {
          sendError(res, 400, err instanceof Error ? err.message : 'Invalid JSON body.');
          return true;
        }

        if (
          body &&
          (body.deviceId !== undefined ||
            body.deviceInfo !== undefined ||
            body.linkedDevice !== undefined ||
            body.deviceModel !== undefined)
        ) {
          sendError(
            res,
            400,
            'Client-supplied device identifiers are not accepted. The bound device identity is derived strictly from the trusted server license record.',
            'INVALID_REQUEST'
          );
          return true;
        }

        let requestedLicenseId: string | undefined;
        if (body && body.licenseId !== undefined && body.licenseId !== null) {
          if (typeof body.licenseId !== 'string' || !body.licenseId.trim()) {
            sendError(res, 400, 'Invalid licenseId.', 'INVALID_REQUEST');
            return true;
          }
          requestedLicenseId = body.licenseId.trim();
        }

        const unbindResult = await unbindLicenseDeviceForUser(requestedLicenseId, {
          googleSub: authResult.user.googleSub,
          email: authResult.user.email,
          emailVerified: authResult.user.emailVerified,
        });

        if (!unbindResult.success) {
          sendJson(res, unbindResult.status, {
            success: false,
            error: unbindResult.error || 'Unable to unlink Android device.',
            code: unbindResult.code,
            ...(unbindResult.nextUnbindAvailableAt
              ? { nextUnbindAvailableAt: unbindResult.nextUnbindAvailableAt }
              : {}),
          });
          return true;
        }

        sendJson(res, 200, {
          success: true,
          message: unbindResult.message,
          licenseSummary: unbindResult.licenseSummary,
        });
        return true;
      }

      // 8. POST /api/account/license/logout (Logs license out of website session WITHOUT unbinding server-side device)
      if (pathname === '/api/account/license/logout') {
        if (method !== 'POST') {
          sendError(res, 405, `Method ${method} Not Allowed. Expected POST.`);
          return true;
        }

        if (!verifySameOriginRequest(req)) {
          sendError(res, 403, 'Cross-origin requests are not permitted.', 'CSRF_ORIGIN_MISMATCH');
          return true;
        }

        const logoutLimit = checkRateLimit(req, {
          namespace: 'account_license_logout',
          maxRequests: 15,
          windowMs: 60_000,
        });
        applyRateLimitHeaders(res, logoutLimit);
        if (!logoutLimit.allowed) {
          sendError(res, 429, `Too many requests. Please wait ${logoutLimit.retryAfterSeconds}s.`, 'RATE_LIMITED');
          return true;
        }

        const authResult = await getAuthenticatedUserFromRequest(req);
        if (!authResult.authenticated || !authResult.user) {
          if (authResult.hadCookie && !authResult.storageUnavailable) {
            clearUserSessionCookie(req, res);
          }
          sendError(res, 401, 'Authentication required.', 'UNAUTHENTICATED');
          return true;
        }

        let body: { licenseId?: unknown } = {};
        try {
          body = await parseJsonBody<{ licenseId?: unknown }>(req);
        } catch (err) {
          sendError(res, 400, err instanceof Error ? err.message : 'Invalid JSON body.');
          return true;
        }

        const licenseId = typeof body.licenseId === 'string' ? body.licenseId.trim() : '';
        if (!licenseId) {
          sendError(res, 400, 'License ID is required.');
          return true;
        }

        const loggedOut = await logoutLicenseForUser(licenseId, {
          googleSub: authResult.user.googleSub,
          email: authResult.user.email,
          emailVerified: authResult.user.emailVerified,
        });

        if (!loggedOut.success) {
          sendError(res, loggedOut.status, loggedOut.error || 'Unable to log out license.', loggedOut.code);
          return true;
        }

        await invalidateUserSessionFromRequest(req, res);
        sendJson(res, 200, {
          success: true,
          loggedOut: true,
          deviceBindingPreserved: true,
          message:
            loggedOut.message ||
            'License logged out of your website session. Your Android device binding remains active.',
        });
        return true;
      }

      sendError(res, 404, `Endpoint ${method} ${pathname} not found.`);
      return true;
    }

    // ----------------------------------------------------
    // PUBLIC ENDPOINTS
    // ----------------------------------------------------

    // 1. GET /api/releases/latest
    if (pathname === '/api/releases/latest' && method === 'GET') {
      const latest = await getLatestPublishedRelease();
      if (!latest) {
        sendJson(
          res,
          200,
          {
            published: false,
            message: 'No official APK release has been published yet.',
          },
          PUBLIC_RELEASE_CACHE_CONTROL
        );
        return true;
      }

      const binaryVerified = await resolveReleaseBinaryVerified(latest);

      sendJson(
        res,
        200,
        {
          published: true,
          release: sanitizePublicReleaseForResponse(latest, binaryVerified),
        },
        PUBLIC_RELEASE_CACHE_CONTROL
      );
      return true;
    }

    // 2. GET /api/releases/manifest
    if (pathname === '/api/releases/manifest' && method === 'GET') {
      const latest = await getLatestPublishedRelease();
      if (!latest) {
        sendJson(
          res,
          404,
          {
            error: 'No published releases found',
          },
          PUBLIC_RELEASE_CACHE_CONTROL
        );
        return true;
      }

      const manifest: ReleaseManifest = {
        applicationId: latest.applicationId || OFFICIAL_ZOYA_PACKAGE,
        latestRelease: {
          versionName: latest.versionName,
          versionCode: latest.versionCode,
          downloadUrl: latest.downloadUrl,
          sha256: latest.sha256,
          fileSize: latest.fileSize,
          fileSizeFormatted: latest.fileSizeFormatted,
          minAndroidVersion: latest.minAndroidVersion,
          minSdkVersion: latest.minSdkVersion ?? null,
          targetSdkVersion: latest.targetSdkVersion ?? null,
          releaseDate: latest.releaseDate,
          releaseNotes: latest.releaseNotes,
        },
        publishedAt: latest.publishedAt || latest.createdAt,
      };

      sendJson(res, 200, manifest, PUBLIC_RELEASE_CACHE_CONTROL);
      return true;
    }

    // 3. GET/HEAD /api/releases/download
    if (pathname === '/api/releases/download' && (method === 'GET' || method === 'HEAD')) {
      const releaseId = parsedUrl.searchParams.get('id');
      let targetRelease: ReleaseMetadata | null = null;

      if (releaseId) {
        targetRelease = await getReleaseById(releaseId);
      } else {
        targetRelease = await getLatestPublishedRelease();
      }

      // Never allow unpublished draft releases to be downloaded via the public endpoint
      if (!targetRelease || !targetRelease.isPublished) {
        sendError(res, 404, 'Release not found.');
        return true;
      }

      // If this published release is backed by GitHub Releases storage, issue a 302 redirect
      const githubDownloadUrl =
        typeof targetRelease.githubDownloadUrl === 'string'
          ? targetRelease.githubDownloadUrl.trim()
          : '';
      if (githubDownloadUrl.startsWith('https://')) {
        const redirectLocation = await resolveGitHubAssetRedirectUrl(
          githubDownloadUrl,
          method === 'HEAD' ? 'HEAD' : 'GET'
        );
        res.statusCode = 302;
        res.setHeader('Location', redirectLocation);
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.end();
        return true;
      }

      // Existing Firestore chunks download path (preserved for v1.0.2 and legacy releases)
      const apkBuffer = await getApkBuffer(
        targetRelease.storageKey,
        targetRelease.storagePath,
        targetRelease.chunkCount
      );

      if (!apkBuffer || !isValidApkHeader(apkBuffer)) {
        sendError(
          res,
          404,
          'APK file binary missing from persistent cloud storage. Please re-upload and publish the APK in the Admin Portal.'
        );
        return true;
      }

      const cleanVersion = (targetRelease.versionName || 'latest')
        .trim()
        .replace(/[^a-zA-Z0-9._-]/g, '-');
      const outputFilename = `zoya-assistant-${cleanVersion}.apk`;

      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/vnd.android.package-archive');
      res.setHeader('Content-Disposition', `attachment; filename="${outputFilename}"`);
      res.setHeader('Content-Length', String(apkBuffer.length));
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.setHeader('X-Content-Type-Options', 'nosniff');

      if (method === 'HEAD') {
        res.end();
        return true;
      }

      res.end(apkBuffer);
      return true;
    }

    // 4. POST /api/devices/register (Public Android FCM token registration endpoint)
    if (pathname === '/api/devices/register') {
      if (method !== 'POST') {
        sendError(res, 405, `Method ${method} Not Allowed. Expected POST.`);
        return true;
      }

      let body: {
        token?: string;
        platform?: string;
        applicationId?: string;
        appVersion?: string;
        versionCode?: number;
      } = {};
      try {
        body = await parseJsonBody(req);
      } catch (err) {
        sendError(res, 400, err instanceof Error ? err.message : 'Invalid JSON body.');
        return true;
      }

      if (!body.token || typeof body.token !== 'string' || body.token.trim().length < 20) {
        sendError(res, 400, 'Valid FCM registration token is required.');
        return true;
      }

      const { deviceId } = await registerFcmDeviceToken({
        token: body.token,
        platform: body.platform || 'android',
        applicationId: body.applicationId || 'com.riyajul.zoya',
        appVersion: body.appVersion,
        versionCode: body.versionCode,
      });

      sendJson(res, 200, {
        success: true,
        deviceId,
        message: 'Android device registered for Zoya release notifications.',
      });
      return true;
    }

    // 5. POST /api/licenses/activate (Stage 2 Fast Active — rate-limited license activation)
    if (pathname === '/api/licenses/activate') {
      if (method !== 'POST') {
        sendError(res, 405, `Method ${method} Not Allowed. Expected POST.`);
        return true;
      }

      const rateLimit = checkRateLimit(req, {
        namespace: 'license_activate',
        maxRequests: 20,
        windowMs: 60_000,
      });
      applyRateLimitHeaders(res, rateLimit);

      if (!rateLimit.allowed) {
        sendJson(res, 429, {
          success: false,
          valid: false,
          status: 'rate_limited',
          code: 'RATE_LIMITED',
          error: `Too many license activation requests. Please wait ${rateLimit.retryAfterSeconds}s and try again.`,
        });
        return true;
      }

      let body: {
        licenseKey?: unknown;
        entitlementToken?: unknown;
        deviceInfo?: {
          deviceId?: unknown;
          deviceModel?: unknown;
          androidVersion?: unknown;
          appVersion?: unknown;
        } | null;
      } = {};
      try {
        body = await parseJsonBody(req);
      } catch (err) {
        sendJson(res, 400, {
          success: false,
          valid: false,
          status: 'malformed',
          code: 'MALFORMED_KEY',
          error: err instanceof Error ? err.message : 'Invalid JSON body.',
        });
        return true;
      }

      const result = await activateLicenseForAndroid(body);
      const { httpStatus, ...payload } = result;
      sendJson(res, httpStatus, {
        success: result.valid,
        ...payload,
      });
      return true;
    }

    // 5b. POST /api/licenses/verify (Stage 2 Read-Only License Verification)
    if (pathname === '/api/licenses/verify') {
      if (method !== 'POST') {
        sendError(res, 405, `Method ${method} Not Allowed. Expected POST.`);
        return true;
      }

      const rateLimit = checkRateLimit(req, {
        namespace: 'license_verify',
        maxRequests: 30,
        windowMs: 60_000,
      });
      applyRateLimitHeaders(res, rateLimit);

      if (!rateLimit.allowed) {
        sendJson(res, 429, {
          success: false,
          valid: false,
          status: 'rate_limited',
          code: 'RATE_LIMITED',
          error: `Too many license verification requests. Please wait ${rateLimit.retryAfterSeconds}s and try again.`,
        });
        return true;
      }

      let body: {
        licenseKey?: unknown;
        deviceInfo?: {
          deviceId?: unknown;
          deviceModel?: unknown;
          androidVersion?: unknown;
          appVersion?: unknown;
        } | null;
      } = {};
      try {
        body = await parseJsonBody(req);
      } catch (err) {
        sendJson(res, 400, {
          success: false,
          valid: false,
          status: 'malformed',
          code: 'MALFORMED_KEY',
          error: err instanceof Error ? err.message : 'Invalid JSON body.',
        });
        return true;
      }

      const result = await verifyLicenseForAndroid(body);
      const { httpStatus, ...payload } = result;
      sendJson(res, httpStatus, {
        success: result.valid,
        ...payload,
      });
      return true;
    }

    // 5c. POST /api/licenses/validate (Existing compatible Android license validation endpoint)
    if (pathname === '/api/licenses/validate') {
      if (method !== 'POST') {
        sendError(res, 405, `Method ${method} Not Allowed. Expected POST.`);
        return true;
      }

      const rateLimit = checkRateLimit(req, {
        namespace: 'license_validate',
        maxRequests: 20,
        windowMs: 60_000,
      });
      applyRateLimitHeaders(res, rateLimit);

      if (!rateLimit.allowed) {
        sendJson(res, 429, {
          success: false,
          valid: false,
          status: 'rate_limited',
          code: 'RATE_LIMITED',
          error: `Too many license validation requests. Please wait ${rateLimit.retryAfterSeconds}s and try again.`,
        });
        return true;
      }

      let body: {
        licenseKey?: unknown;
        entitlementToken?: unknown;
        deviceInfo?: {
          deviceId?: unknown;
          deviceModel?: unknown;
          androidVersion?: unknown;
          appVersion?: unknown;
        } | null;
      } = {};
      try {
        body = await parseJsonBody(req);
      } catch (err) {
        sendJson(res, 400, {
          success: false,
          valid: false,
          status: 'malformed',
          code: 'MALFORMED_KEY',
          error: err instanceof Error ? err.message : 'Invalid JSON body.',
        });
        return true;
      }

      const result = await validateLicenseForAndroid(body);
      const { httpStatus, ...payload } = result;
      sendJson(res, httpStatus, {
        success: result.valid,
        ...payload,
      });
      return true;
    }

    // 5d. POST /api/licenses/fcm/register (Device-specific FCM token registration bound to an active license)
    if (pathname === '/api/licenses/fcm/register') {
      if (method !== 'POST') {
        sendError(res, 405, `Method ${method} Not Allowed. Expected POST.`);
        return true;
      }

      const rateLimit = checkRateLimit(req, {
        namespace: 'license_fcm_register',
        maxRequests: 20,
        windowMs: 60_000,
      });
      applyRateLimitHeaders(res, rateLimit);

      if (!rateLimit.allowed) {
        sendJson(res, 429, {
          success: false,
          code: 'RATE_LIMITED',
          error: `Too many FCM registration requests. Please wait ${rateLimit.retryAfterSeconds}s and try again.`,
        });
        return true;
      }

      let body: {
        licenseKey?: unknown;
        deviceId?: unknown;
        deviceInfo?: { deviceId?: unknown } | null;
        fcmToken?: unknown;
        token?: unknown;
      } = {};
      try {
        body = await parseJsonBody(req);
      } catch (err) {
        sendJson(res, 400, {
          success: false,
          code: 'MALFORMED_KEY',
          error: err instanceof Error ? err.message : 'Invalid JSON body.',
        });
        return true;
      }

      const result = await registerLicenseDeviceFcmToken(body);
      const { httpStatus, ...payload } = result;
      sendJson(res, httpStatus, payload);
      return true;
    }

    // 5e. GET /api/licenses/jwks (Read-only public EC P-256 JWK Set for offline Android ES256 verification)
    if (pathname === '/api/licenses/jwks') {
      if (method !== 'GET') {
        sendError(res, 405, `Method ${method} Not Allowed. Expected GET.`);
        return true;
      }

      const rateLimit = checkRateLimit(req, {
        namespace: 'license_jwks',
        maxRequests: 60,
        windowMs: 60_000,
      });
      applyRateLimitHeaders(res, rateLimit);

      if (!rateLimit.allowed) {
        sendJson(res, 429, {
          success: false,
          code: 'RATE_LIMITED',
          error: `Too many JWKS requests. Please wait ${rateLimit.retryAfterSeconds}s and try again.`,
        });
        return true;
      }

      const jwks = getEntitlementPublicJwks();
      if (!res.writableEnded && !res.headersSent) {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'public, max-age=300, stale-while-revalidate=60');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.end(JSON.stringify(jwks));
      }
      return true;
    }

    // ----------------------------------------------------
    // ADMIN AUTHENTICATION ENDPOINTS
    // ----------------------------------------------------

    // POST /api/admin/login
    if (pathname === '/api/admin/login') {
      if (method !== 'POST') {
        sendError(res, 405, `Method ${method} Not Allowed. Expected POST.`);
        return true;
      }

      const loginRateLimit = checkRateLimit(req, {
        namespace: 'admin_login',
        maxRequests: 10,
        windowMs: 60_000,
      });
      applyRateLimitHeaders(res, loginRateLimit);

      if (!loginRateLimit.allowed) {
        sendJson(res, 429, {
          success: false,
          code: 'RATE_LIMITED',
          error: `Too many login attempts. Please wait ${loginRateLimit.retryAfterSeconds}s before trying again.`,
        });
        return true;
      }

      // Fail closed immediately if required admin environment configuration is missing or invalid
      getAdminPin();
      getJwtSecret();

      let body: { pin?: string | number; email?: string; password?: string } = {};
      try {
        body = await parseJsonBody<{ pin?: string | number; email?: string; password?: string }>(req);
      } catch (err) {
        sendError(res, 400, err instanceof Error ? err.message : 'Invalid JSON body.');
        return true;
      }

      const pin = body && body.pin !== undefined && body.pin !== null ? String(body.pin).trim() : '';
      const email = body && typeof body.email === 'string' ? body.email.trim() : '';
      const password = body && typeof body.password === 'string' ? body.password : '';

      let user = null;
      if (pin.length > 0) {
        user = authenticateAdminPin(pin);
      } else if (email || password) {
        user = authenticateAdmin(email, password);
      } else {
        sendError(res, 400, 'Administrator PIN is required.');
        return true;
      }

      if (!user) {
        sendError(res, 401, 'Invalid administrator PIN.');
        return true;
      }

      const token = createToken(user);
      res.setHeader('Set-Cookie', buildAdminSessionCookie(req, token, 7200));

      sendJson(res, 200, {
        success: true,
        token,
        user: { email: user.email, name: user.name, role: user.role },
      });
      return true;
    }

    // GET /api/admin/session
    if (pathname === '/api/admin/session') {
      if (method !== 'GET') {
        sendError(res, 405, `Method ${method} Not Allowed. Expected GET.`);
        return true;
      }

      const token = extractAuthToken(req.headers);
      const user = verifyToken(token);

      if (!user) {
        sendJson(res, 200, { authenticated: false });
        return true;
      }

      sendJson(res, 200, {
        authenticated: true,
        token: token,
        user: { email: user.email, name: user.name, role: user.role },
      });
      return true;
    }

    // POST /api/admin/logout
    if (pathname === '/api/admin/logout' && method === 'POST') {
      if (!verifySameOriginRequest(req)) {
        sendError(res, 403, 'Cross-origin logout requests are not permitted.', 'CSRF_ORIGIN_MISMATCH');
        return true;
      }

      res.setHeader('Set-Cookie', buildAdminSessionCookie(req, '', 0));
      sendJson(res, 200, { success: true, message: 'Logged out successfully.' });
      return true;
    }

    // ----------------------------------------------------
    // PROTECTED ADMIN ENDPOINTS (Require Valid Token)
    // ----------------------------------------------------
    if (pathname.startsWith('/api/admin/')) {
      const { token, source: tokenSource } = extractAuthTokenDetails(req.headers);
      const user = verifyToken(token);

      if (!user) {
        sendError(res, 401, 'Unauthorized: Admin authentication token is required or expired.');
        return true;
      }

      const isMutatingMethod =
        method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';
      if (isMutatingMethod && tokenSource === 'cookie' && !verifySameOriginRequest(req)) {
        sendError(
          res,
          403,
          'Cross-origin cookie-authenticated admin requests are not permitted.',
          'CSRF_ORIGIN_MISMATCH'
        );
        return true;
      }

      // Temporary Admin-Protected READ-ONLY GitHub Releases Connection Test Endpoint
      if (
        method === 'GET' &&
        (pathname === '/api/admin/github-test' ||
          pathname === '/api/admin/releases/github-test' ||
          (pathname === '/api/admin/releases' &&
            parsedUrl.searchParams.get('action') === 'github-test'))
      ) {
        const result = await verifyGitHubReleasesConnectionReadOnly();
        sendJson(
          res,
          200,
          result,
          'no-store, no-cache, must-revalidate, private'
        );
        return true;
      }

      // GET /api/admin/releases
      if (pathname === '/api/admin/releases' && method === 'GET') {
        const [releases, fcmStatus] = await Promise.all([
          getAllReleases(),
          getFcmStatus(),
        ]);
        releases.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

        const enriched = await Promise.all(
          releases.map(async (r) => ({
            ...r,
            binaryVerified: await resolveReleaseBinaryVerified(r),
          }))
        );

        sendJson(
          res,
          200,
          { success: true, releases: enriched, fcmStatus },
          'no-store, no-cache, must-revalidate, private'
        );
        return true;
      }

      // GET /api/admin/upload?phase=status — inspect already-uploaded chunks for safe resume
      if (pathname === '/api/admin/upload' && method === 'GET') {
        const phase = parsedUrl.searchParams.get('phase');
        if (phase === 'status') {
          const storageKey = (parsedUrl.searchParams.get('storageKey') || '').trim();
          const totalChunks = Number(parsedUrl.searchParams.get('totalChunks'));
          if (!storageKey || !Number.isInteger(totalChunks) || totalChunks <= 0) {
            sendError(res, 400, 'Invalid status parameters for APK chunk inspection.');
            return true;
          }
          const uploadedChunks = await getUploadedChunkIndices(storageKey, totalChunks);
          sendJson(res, 200, {
            success: true,
            storageKey,
            totalChunks,
            uploadedChunks,
          });
          return true;
        }
      }

      // POST /api/admin/upload
      if (pathname === '/api/admin/upload' && method === 'POST') {
        const phase = parsedUrl.searchParams.get('phase');

        // Mode 1: Chunked binary upload (512 KB chunks for reliable serverless uploads)
        if (phase === 'chunk') {
          const storageKey = (parsedUrl.searchParams.get('storageKey') || '').trim();
          const index = Number(parsedUrl.searchParams.get('index'));
          const totalChunks = Number(parsedUrl.searchParams.get('totalChunks'));
          const expectedSizeParam = parsedUrl.searchParams.get('expectedSize');
          const expectedSize =
            expectedSizeParam !== null && expectedSizeParam.trim() !== ''
              ? Number(expectedSizeParam)
              : undefined;
          const expectedChunkSha256 = (
            parsedUrl.searchParams.get('chunkSha256') ||
            (typeof req.headers['x-chunk-sha256'] === 'string' ? req.headers['x-chunk-sha256'] : '') ||
            ''
          ).trim();

          if (
            !storageKey ||
            !Number.isInteger(index) ||
            index < 0 ||
            !Number.isInteger(totalChunks) ||
            totalChunks <= 0 ||
            index >= totalChunks
          ) {
            sendError(res, 400, `Invalid chunk parameters (index=${index}, totalChunks=${totalChunks}).`);
            return true;
          }

          if (
            expectedSize !== undefined &&
            (!Number.isInteger(expectedSize) || expectedSize <= 0 || expectedSize > APK_CHUNK_SIZE)
          ) {
            sendError(
              res,
              400,
              `Invalid expectedSize (${expectedSizeParam}) for chunk ${index + 1}/${totalChunks}. Maximum chunk size is ${APK_CHUNK_SIZE} bytes.`
            );
            return true;
          }

          let chunkBuffer: Buffer;
          try {
            chunkBuffer = await readBinaryBody(req);
          } catch (streamErr) {
            sendError(
              res,
              408,
              streamErr instanceof Error
                ? `Chunk ${index + 1}/${totalChunks} read error: ${streamErr.message}`
                : `Chunk ${index + 1}/${totalChunks} binary stream failed.`
            );
            return true;
          }

          if (!chunkBuffer || chunkBuffer.length === 0) {
            sendError(res, 400, `Empty chunk payload received for chunk ${index + 1}/${totalChunks}.`);
            return true;
          }

          try {
            await storeApkChunk(
              storageKey,
              index,
              totalChunks,
              chunkBuffer,
              expectedSize,
              expectedChunkSha256 || undefined
            );
          } catch (storeErr) {
            sendError(
              res,
              400,
              storeErr instanceof Error
                ? storeErr.message
                : `Failed to store chunk ${index + 1}/${totalChunks}.`
            );
            return true;
          }

          sendJson(res, 200, {
            success: true,
            index,
            totalChunks,
            size: chunkBuffer.length,
          });
          return true;
        }

        // Mode 2: Finalize chunked upload, verify ALL chunks & checksum, inspect APK metadata, and create draft record
        if (phase === 'finalize') {
          const body = await parseJsonBody<{
            storageKey: string;
            fileName: string;
            fileSize: number;
            totalChunks: number;
            sha256?: string;
          }>(req);

          const storageKey = (body.storageKey || '').trim();
          const fileName = path.basename(body.fileName || 'zoya-assistant.apk');
          const totalChunks = Number(body.totalChunks) || 0;
          const expectedFileSize = Number(body.fileSize) || 0;
          const clientSha256 = (body.sha256 || '').trim().toLowerCase();

          if (
            !storageKey ||
            !fileName.toLowerCase().endsWith('.apk') ||
            !Number.isInteger(totalChunks) ||
            totalChunks <= 0
          ) {
            sendError(res, 400, 'Invalid finalize parameters for APK upload.');
            return true;
          }

          if (
            expectedFileSize > 0 &&
            Math.ceil(expectedFileSize / APK_CHUNK_SIZE) !== totalChunks
          ) {
            sendError(
              res,
              400,
              `Chunk count mismatch: fileSize (${expectedFileSize} bytes) requires ${Math.ceil(expectedFileSize / APK_CHUNK_SIZE)} chunks of 512 KB, but totalChunks=${totalChunks} was specified.`
            );
            return true;
          }

          const verification = await verifyAndAssembleStoredChunks(
            storageKey,
            totalChunks,
            expectedFileSize > 0 ? expectedFileSize : undefined
          );

          if (!verification.verified || !verification.apkBuffer) {
            // Do NOT delete stored chunks here so the client can retry only missing/corrupted chunks
            sendJson(res, 400, {
              success: false,
              error:
                verification.reason ||
                'APK chunks failed verification in persistent cloud storage.',
              code: 'INCOMPLETE_OR_CORRUPTED_CHUNKS',
              missingChunks: verification.missingChunks,
              corruptedChunks: verification.corruptedChunks,
              actualTotalSize: verification.actualTotalSize,
            });
            return true;
          }

          const apkBuffer = verification.apkBuffer;
          if (!isValidApkHeader(apkBuffer)) {
            await deleteStoredChunks(storageKey, totalChunks);
            sendError(
              res,
              400,
              'Invalid APK binary: Could not reassemble a valid Android package from uploaded chunks.'
            );
            return true;
          }

          const serverSha256 = crypto.createHash('sha256').update(apkBuffer).digest('hex');
          if (clientSha256 && serverSha256.toLowerCase() !== clientSha256) {
            await deleteStoredChunks(storageKey, totalChunks);
            sendError(
              res,
              400,
              `APK SHA-256 integrity check failed after chunk reassembly (expected ${clientSha256.slice(0, 12)}..., got ${serverSha256.slice(0, 12)}...). Please retry the upload.`
            );
            return true;
          }

          let parsedApk;
          try {
            parsedApk = parseApkBuffer(apkBuffer);
          } catch (err) {
            await deleteStoredChunks(storageKey, totalChunks);
            sendError(
              res,
              400,
              err instanceof Error ? err.message : 'Failed to parse AndroidManifest.xml from APK.'
            );
            return true;
          }

          if (parsedApk.packageName !== OFFICIAL_ZOYA_PACKAGE) {
            await deleteStoredChunks(storageKey, totalChunks);
            sendError(
              res,
              400,
              `Invalid Android package name "${parsedApk.packageName}". Only the official Zoya package ("${OFFICIAL_ZOYA_PACKAGE}") can be uploaded.`
            );
            return true;
          }

          const latestPublished = await getLatestPublishedRelease();
          if (latestPublished && parsedApk.versionCode <= latestPublished.versionCode) {
            await deleteStoredChunks(storageKey, totalChunks);
            sendError(
              res,
              400,
              `Version conflict: Uploaded APK versionCode (${parsedApk.versionCode}) must be strictly greater than the currently published release (${latestPublished.versionName}, versionCode ${latestPublished.versionCode}) to prevent duplicate or downgrade releases.`
            );
            return true;
          }

          const draftId = `rel_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
          const downloadUrl = `/api/releases/download?id=${draftId}`;
          const nowIso = new Date().toISOString();

          const newDraft: ReleaseMetadata = {
            id: draftId,
            versionName: parsedApk.versionName,
            versionCode: parsedApk.versionCode,
            applicationId: parsedApk.packageName,
            fileName,
            fileSize: parsedApk.fileSize,
            fileSizeFormatted: parsedApk.fileSizeFormatted,
            sha256: serverSha256,
            storageKey,
            storagePath: `apk_chunks/${storageKey}`,
            chunkCount: totalChunks,
            binaryVerified: true,
            downloadUrl,
            releaseDate: '',
            releaseNotes: '',
            minAndroidVersion: parsedApk.minAndroidVersion,
            minSdkVersion: parsedApk.minSdkVersion,
            targetSdkVersion: parsedApk.targetSdkVersion,
            targetAndroidVersion: parsedApk.targetAndroidVersion,
            isPublished: false,
            createdAt: nowIso,
            updatedAt: nowIso,
          };

          await saveRelease(newDraft);

          sendJson(res, 201, {
            success: true,
            message:
              'APK uploaded, inspected, and verified in persistent storage. Ready for release publication.',
            draft: newDraft,
          });
          return true;
        }

        // Mode 3: Standard single-request binary upload
        const filenameHeader = req.headers['x-filename'];
        const filename =
          typeof filenameHeader === 'string'
            ? decodeURIComponent(filenameHeader)
            : 'zoya-assistant.apk';

        if (!filename.toLowerCase().endsWith('.apk')) {
          sendError(res, 400, 'Invalid file: Must have a .apk extension.');
          return true;
        }

        const buffer = await readBinaryBody(req);
        if (buffer.length < 64) {
          sendError(res, 400, 'File is empty or too small to be a valid APK package.');
          return true;
        }

        let parsedApk;
        try {
          parsedApk = parseApkBuffer(buffer);
        } catch (err) {
          sendError(res, 400, err instanceof Error ? err.message : 'Failed to parse AndroidManifest.xml from APK.');
          return true;
        }

        if (parsedApk.packageName !== OFFICIAL_ZOYA_PACKAGE) {
          sendError(
            res,
            400,
            `Invalid Android package name "${parsedApk.packageName}". Only the official Zoya package ("${OFFICIAL_ZOYA_PACKAGE}") can be uploaded.`
          );
          return true;
        }

        const latestPublished = await getLatestPublishedRelease();
        if (latestPublished && parsedApk.versionCode <= latestPublished.versionCode) {
          sendError(
            res,
            400,
            `Version conflict: Uploaded APK versionCode (${parsedApk.versionCode}) must be strictly greater than the currently published release (${latestPublished.versionName}, versionCode ${latestPublished.versionCode}) to prevent duplicate or downgrade releases.`
          );
          return true;
        }

        const stored = await storeApkBuffer(buffer, filename);
        const draftId = `rel_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
        const downloadUrl = `/api/releases/download?id=${draftId}`;
        const nowIso = new Date().toISOString();

        const newDraft: ReleaseMetadata = {
          id: draftId,
          versionName: parsedApk.versionName,
          versionCode: parsedApk.versionCode,
          applicationId: parsedApk.packageName,
          fileName: filename,
          fileSize: stored.fileSize,
          fileSizeFormatted: stored.fileSizeFormatted,
          sha256: stored.sha256,
          storageKey: stored.storageKey,
          storagePath: stored.storagePath,
          chunkCount: stored.chunkCount,
          binaryVerified: true,
          downloadUrl,
          releaseDate: '',
          releaseNotes: '',
          minAndroidVersion: parsedApk.minAndroidVersion,
          minSdkVersion: parsedApk.minSdkVersion,
          targetSdkVersion: parsedApk.targetSdkVersion,
          targetAndroidVersion: parsedApk.targetAndroidVersion,
          isPublished: false,
          createdAt: nowIso,
          updatedAt: nowIso,
        };

        await saveRelease(newDraft);

        sendJson(res, 201, {
          success: true,
          message: 'APK uploaded, inspected, and verified in persistent storage. Ready for release publication.',
          draft: newDraft,
        });
        return true;
      }

      // POST /api/admin/publish
      if (pathname === '/api/admin/publish' && method === 'POST') {
        const body = await parseJsonBody<{
          draftId: string;
          releaseNotes?: string;
        }>(req);

        const draftId = typeof body.draftId === 'string' ? body.draftId.trim() : '';
        if (!draftId) {
          sendError(res, 400, 'Draft ID is required.');
          return true;
        }

        if (inFlightPublishDraftIds.has(draftId)) {
          sendError(
            res,
            409,
            'Release publication is already in progress for this draft. Please wait for the active publish operation to finish.',
            'PUBLISH_IN_PROGRESS'
          );
          return true;
        }

        inFlightPublishDraftIds.add(draftId);
        try {
          const draft = await getReleaseById(draftId);
          if (!draft) {
            sendError(res, 404, 'Draft release record not found.');
            return true;
          }

          if (draft.isPublished) {
            sendError(
              res,
              400,
              `Release ${draft.versionName} (versionCode ${draft.versionCode}) is already published.`
            );
            return true;
          }

          // Reassemble and verify the full APK binary from persistent Firestore chunks before GitHub upload
          const apkBuffer = await getApkBuffer(
            draft.storageKey,
            draft.storagePath,
            draft.chunkCount
          );
          if (!apkBuffer || !isValidApkHeader(apkBuffer)) {
            sendError(
              res,
              400,
              'Cannot publish release: APK binary is missing or corrupted in persistent cloud storage. Please re-upload the APK file.'
            );
            return true;
          }

          const actualSha256 = crypto.createHash('sha256').update(apkBuffer).digest('hex');
          if (draft.sha256 && actualSha256.toLowerCase() !== draft.sha256.trim().toLowerCase()) {
            sendError(
              res,
              400,
              'Cannot publish release: Assembled APK SHA-256 checksum does not match draft SHA-256.'
            );
            return true;
          }

          // Ensure metadata was genuinely extracted from the APK binary
          let versionName = (draft.versionName || '').trim();
          let versionCode = Number(draft.versionCode);
          let applicationId = (draft.applicationId || '').trim();
          let minAndroidVersion = draft.minAndroidVersion;
          let minSdkVersion = draft.minSdkVersion ?? null;
          let targetSdkVersion = draft.targetSdkVersion ?? null;
          let targetAndroidVersion = draft.targetAndroidVersion ?? null;
          const fileSize = apkBuffer.length;
          const fileSizeFormatted = formatBytes(apkBuffer.length);

          if (!versionName || !versionCode || !applicationId) {
            try {
              const parsed = parseApkBuffer(apkBuffer);
              versionName = parsed.versionName;
              versionCode = parsed.versionCode;
              applicationId = parsed.packageName;
              minAndroidVersion = parsed.minAndroidVersion;
              minSdkVersion = parsed.minSdkVersion;
              targetSdkVersion = parsed.targetSdkVersion;
              targetAndroidVersion = parsed.targetAndroidVersion;
            } catch (err) {
              sendError(res, 400, err instanceof Error ? err.message : 'Invalid APK binary.');
              return true;
            }
          }

          if (applicationId !== OFFICIAL_ZOYA_PACKAGE) {
            sendError(
              res,
              400,
              `Cannot publish release: APK package name "${applicationId}" does not match official Zoya package "${OFFICIAL_ZOYA_PACKAGE}".`
            );
            return true;
          }

          if (!versionName) {
            sendError(res, 400, 'Cannot publish release: APK versionName is missing.');
            return true;
          }

          if (!versionCode || isNaN(versionCode) || versionCode <= 0 || !Number.isInteger(versionCode)) {
            sendError(res, 400, 'Cannot publish release: APK versionCode must be a positive integer.');
            return true;
          }

          const latestPublished = await getLatestPublishedRelease();
          if (latestPublished && latestPublished.id !== draft.id) {
            if (versionCode <= latestPublished.versionCode) {
              sendError(
                res,
                400,
                `Cannot publish release: APK versionCode (${versionCode}) must be strictly greater than the currently published release (${latestPublished.versionName}, versionCode ${latestPublished.versionCode}) to prevent duplicate or downgrade releases.`
              );
              return true;
            }
          }

          const cleanReleaseNotes = (body.releaseNotes || '').trim();

          // Step 1: Upload APK to GitHub Releases as an unpublished draft and verify exact asset size
          let githubUpload;
          try {
            githubUpload = await uploadAndVerifyGitHubDraftReleaseAsset({
              draftId: draft.id,
              versionName,
              versionCode,
              fileName: draft.fileName,
              expectedFileSize: draft.fileSize > 0 ? draft.fileSize : fileSize,
              sha256: actualSha256,
              releaseNotes: cleanReleaseNotes,
              apkBuffer,
              existingGitHubReleaseId: draft.githubReleaseId ?? null,
            });
          } catch (ghErr) {
            if (ghErr instanceof GitHubReleasesError) {
              sendError(res, ghErr.status, ghErr.message, ghErr.code);
              return true;
            }
            sendError(
              res,
              502,
              ghErr instanceof Error
                ? ghErr.message
                : 'Failed to upload APK binary to GitHub Releases.'
            );
            return true;
          }

          // Step 2: Write-ahead GitHub release/asset metadata to Firestore while keeping isPublished: false
          try {
            await updateReleaseGitHubMetadata(draft.id, {
              githubReleaseId: githubUpload.githubReleaseId,
              githubAssetId: githubUpload.githubAssetId,
              githubTagName: githubUpload.githubTagName,
              githubDownloadUrl: githubUpload.githubDownloadUrl,
              storageBackend: 'github',
            });
          } catch {
            sendError(
              res,
              503,
              'Cloud Firestore is temporarily unavailable while recording GitHub release checkpoint. Please retry publishing.',
              'STORAGE_UNAVAILABLE'
            );
            return true;
          }

          // Step 3: Flip GitHub Release from draft: true to draft: false (live)
          try {
            await finalizeGitHubReleasePublication(githubUpload.githubReleaseId);
          } catch (ghPubErr) {
            if (ghPubErr instanceof GitHubReleasesError) {
              sendError(res, ghPubErr.status, ghPubErr.message, ghPubErr.code);
              return true;
            }
            sendError(
              res,
              502,
              ghPubErr instanceof Error
                ? ghPubErr.message
                : 'Failed to finalize release publication on GitHub Releases.'
            );
            return true;
          }

          // Step 4: Persist isPublished: true in Cloud Firestore with automatic retry & reverse compensation
          const nowIso = new Date().toISOString();
          const serverReleaseDate = nowIso.split('T')[0];

          const updatedRelease: ReleaseMetadata = {
            ...draft,
            versionName,
            versionCode,
            applicationId,
            fileSize,
            fileSizeFormatted,
            sha256: actualSha256,
            releaseNotes: cleanReleaseNotes,
            minAndroidVersion,
            minSdkVersion,
            targetSdkVersion,
            targetAndroidVersion,
            releaseDate: serverReleaseDate,
            isPublished: true,
            binaryVerified: true,
            githubReleaseId: githubUpload.githubReleaseId,
            githubAssetId: githubUpload.githubAssetId,
            githubTagName: githubUpload.githubTagName,
            githubDownloadUrl: githubUpload.githubDownloadUrl,
            storageBackend: 'github',
            publishedAt: nowIso,
            updatedAt: nowIso,
          };

          let firestoreCommitted = false;
          let lastFirestoreErr: unknown = null;
          for (let attempt = 1; attempt <= 3; attempt++) {
            try {
              await saveRelease(updatedRelease);
              firestoreCommitted = true;
              break;
            } catch (fsErr) {
              lastFirestoreErr = fsErr;
              if (attempt < 3) {
                await new Promise((resolve) => setTimeout(resolve, 150 * attempt));
              }
            }
          }

          if (!firestoreCommitted) {
            // Reverse compensation: revert GitHub Release back to draft: true so unpublished release is never live
            await revertGitHubReleaseToDraft(githubUpload.githubReleaseId);
            console.error('Firestore commit failed after GitHub publish; reverted GitHub release to draft:', lastFirestoreErr);
            sendError(
              res,
              503,
              'Failed to commit published release state to Cloud Firestore. GitHub Release was safely reverted to draft state; please retry.',
              'STORAGE_UNAVAILABLE'
            );
            return true;
          }

          // Step 5: Trigger idempotent FCM push notification ONLY after Firestore publish is confirmed
          const notificationResult = await sendReleasePushNotification(updatedRelease);

          if (notificationResult.sent && notificationResult.sentAt) {
            updatedRelease.notificationSentAt = notificationResult.sentAt;
            updatedRelease.notificationMessageId = notificationResult.messageId;
            await updateReleaseNotificationMetadata(
              updatedRelease.id,
              notificationResult.sentAt,
              notificationResult.messageId
            );
          }

          sendJson(res, 200, {
            success: true,
            message: 'Release published successfully.',
            release: updatedRelease,
            notification: notificationResult,
          });
          return true;
        } finally {
          inFlightPublishDraftIds.delete(draftId);
        }
      }

      // DELETE /api/admin/releases/:id or /api/admin/releases?id=...
      if ((pathname.startsWith('/api/admin/releases/') || pathname === '/api/admin/releases') && method === 'DELETE') {
        const anyReq = req as any;
        const queryId = anyReq.query?.id || parsedUrl.searchParams.get('id');
        const pathId = pathname.startsWith('/api/admin/releases/')
          ? pathname.substring('/api/admin/releases/'.length)
          : '';
        const id = (queryId || pathId || '').trim();

        if (!id) {
          sendError(res, 400, 'Release ID required.');
          return true;
        }

        const deleted = await deleteRelease(id);
        if (!deleted) {
          sendError(res, 404, 'Release not found.');
          return true;
        }

        sendJson(res, 200, { success: true, message: 'Release deleted.' });
        return true;
      }

      // POST /api/admin/notify (Manual Push Notification to subscribed Zoya Android app users)
      if (pathname === '/api/admin/notify') {
        if (method !== 'POST') {
          sendError(res, 405, `Method ${method} Not Allowed. Expected POST.`);
          return true;
        }

        let body: { title?: unknown; message?: unknown; requestId?: unknown } = {};
        try {
          body = await parseJsonBody<{ title?: unknown; message?: unknown; requestId?: unknown }>(req);
        } catch (err) {
          sendError(res, 400, err instanceof Error ? err.message : 'Invalid JSON body.');
          return true;
        }

        const validation = validateAndSanitizeManualNotification(body);
        if (!validation.valid) {
          sendError(res, 400, validation.error);
          return true;
        }

        const result = await sendManualPushNotification({
          title: validation.title,
          message: validation.message,
          requestId: validation.requestId,
        });

        if (result.alreadySent) {
          sendJson(res, 409, {
            success: false,
            error: result.reason || 'Duplicate notification prevented.',
            notification: result,
          });
          return true;
        }

        if (!result.configured) {
          sendJson(res, 503, {
            success: false,
            error:
              result.reason ||
              'Firebase Cloud Messaging credentials are not configured on the server.',
            notification: result,
          });
          return true;
        }

        if (!result.sent) {
          sendJson(res, 502, {
            success: false,
            error: result.reason || 'Failed to dispatch push notification via FCM.',
            notification: result,
          });
          return true;
        }

        sendJson(res, 200, {
          success: true,
          message: `Push notification "${result.title}" sent to topic "${result.topic}".`,
          notification: result,
        });
        return true;
      }

      // ----------------------------------------------------
      // LIFETIME LICENSE MANAGEMENT ENDPOINTS (Admin Only)
      // ----------------------------------------------------

      // GET /api/admin/licenses (List all licenses + summary overview counts)
      if (pathname === '/api/admin/licenses' && method === 'GET') {
        const licenses = await getAllLicenses();
        const stats = computeLicenseStats(licenses);
        sendJson(res, 200, {
          success: true,
          stats,
          licenses: licenses.map(sanitizeLicenseForResponse),
        });
        return true;
      }

      // POST /api/admin/licenses (Generate a new Lifetime license)
      if (pathname === '/api/admin/licenses' && method === 'POST') {
        let body: Record<string, unknown> = {};
        try {
          body = await parseJsonBody<Record<string, unknown>>(req);
        } catch (err) {
          sendError(res, 400, err instanceof Error ? err.message : 'Invalid JSON body.');
          return true;
        }

        const created = await createLifetimeLicense(body, user);
        if (!created.success) {
          sendError(res, created.status, created.error);
          return true;
        }

        sendJson(res, 201, {
          success: true,
          message: `Lifetime license generated for ${created.license.customerName} (Unactivated).`,
          generatedKey: created.generatedKey,
          license: sanitizeLicenseForResponse(created.license),
        });
        return true;
      }

      // GET / POST / PATCH /api/admin/licenses/:id or /api/admin/licenses/:id/key
      if (pathname.startsWith('/api/admin/licenses/')) {
        const anyReq = req as any;
        const queryId = anyReq.query?.id || parsedUrl.searchParams.get('id');
        const rawSubPath = pathname.substring('/api/admin/licenses/'.length).trim();
        const isKeyRequest = rawSubPath.endsWith('/key');
        const cleanSubPath = isKeyRequest ? rawSubPath.slice(0, -'/key'.length).trim() : rawSubPath;
        const licenseId = (
          cleanSubPath && cleanSubPath !== ':id' && cleanSubPath !== '[id]' ? cleanSubPath : queryId || ''
        ).trim();

        if (!licenseId) {
          sendError(res, 400, 'License ID is required.');
          return true;
        }

        // Authenticated admin key decryption endpoint: GET or POST /api/admin/licenses/:id/key
        if (isKeyRequest) {
          const revealed = await revealLicenseKeyByAdmin(licenseId, user);
          if (!revealed.success) {
            sendError(res, revealed.status, revealed.error || 'Failed to retrieve license key.', revealed.code);
            return true;
          }
          sendJson(res, 200, {
            success: true,
            licenseKey: revealed.licenseKey,
          });
          return true;
        }

        // GET /api/admin/licenses/:id (Retrieve full license details & audit history)
        if (method === 'GET') {
          const license = await getLicenseById(licenseId);
          if (!license) {
            sendError(res, 404, 'License record not found.');
            return true;
          }
          sendJson(res, 200, {
            success: true,
            license: sanitizeLicenseForResponse(license),
          });
          return true;
        }

        // POST or PATCH /api/admin/licenses/:id (Reveal, Rebind, or Revoke license)
        if (method === 'POST' || method === 'PATCH') {
          let body: {
            action?: unknown;
            reason?: unknown;
          } = {};
          try {
            body = await parseJsonBody(req);
          } catch (err) {
            sendError(res, 400, err instanceof Error ? err.message : 'Invalid JSON body.');
            return true;
          }

          const action = typeof body.action === 'string' ? body.action.trim() : '';

          if (action === 'reveal' || action === 'get_key') {
            const revealed = await revealLicenseKeyByAdmin(licenseId, user);
            if (!revealed.success) {
              sendError(res, revealed.status, revealed.error || 'Failed to retrieve license key.', revealed.code);
              return true;
            }
            sendJson(res, 200, {
              success: true,
              licenseKey: revealed.licenseKey,
            });
            return true;
          }

          if (action === 'rebind' || action === 'unbind') {
            const rebound = await rebindLicenseDeviceByAdmin(licenseId, body, user);
            if (!rebound.success) {
              sendError(res, rebound.status, rebound.error, rebound.code);
              return true;
            }
            sendJson(res, 200, {
              success: true,
              message: `License device unbound by administrator (${user.name}). Key is now ready for activation on a new phone.`,
              license: sanitizeLicenseForResponse(rebound.license),
            });
            return true;
          }

          if (action === 'restore_device') {
            const restored = await restoreOwnerDeviceBindingByAdmin(licenseId, body, user);
            if (!restored.success) {
              sendError(res, restored.status, restored.error, restored.code);
              return true;
            }
            sendJson(res, 200, {
              success: true,
              message: `Verified owner device binding restored to ${restored.license.linkedDevice?.deviceModel} (${restored.license.linkedDevice?.deviceId}).`,
              license: sanitizeLicenseForResponse(restored.license),
            });
            return true;
          }

          if (action === 'revoke') {
            const revoked = await revokeLicense(licenseId, body, user);
            if (!revoked.success) {
              sendError(res, revoked.status, revoked.error);
              return true;
            }
            sendJson(res, 200, {
              success: true,
              message: `License ${revoked.license.maskedKey} has been revoked.`,
              license: sanitizeLicenseForResponse(revoked.license),
            });
            return true;
          }

          sendError(
            res,
            400,
            'Invalid license action. Supported actions: "reveal", "rebind", "unbind", "restore_device", "revoke".'
          );
          return true;
        }

        sendError(res, 405, `Method ${method} Not Allowed on /api/admin/licenses/:id.`);
        return true;
      }
    }

    // Unmatched API route
    sendError(res, 404, `Endpoint ${method} ${pathname} not found.`);
    return true;
  } catch (err: unknown) {
    if (err instanceof AdminAuthConfigurationError) {
      sendError(res, err.status, err.message, err.code);
      return true;
    }
    if (err instanceof EntitlementSigningConfigurationError) {
      sendError(res, err.status, err.message, err.code);
      return true;
    }
    if (err instanceof LicenseStorageError) {
      sendError(res, 503, err.message, err.code);
      return true;
    }
    console.error('API Error:', err);
    sendError(res, 500, err instanceof Error ? err.message : 'Internal Server Error');
    return true;
  }
}
