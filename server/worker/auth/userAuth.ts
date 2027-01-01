/**
 * Cloudflare Worker Google OAuth 2.0 / OIDC (PKCE) & server-managed Firestore session service.
 * Mirrors `server/userAuth.ts` using pure Web Standard Request/Response/Headers,
 * WebCrypto (`./crypto`), and `WorkerFirestoreAdapter`.
 */

import type { WorkerFirestoreAdapter } from '../firestore/adapter';
import type { FetchLike } from '../firestore/auth';
import type { WorkerEnv, WorkerExecutionContext } from '../types';
import {
  type OAuthTransactionPayload,
  type VerifiedGoogleIdentity,
  generateOAuthSecurityParams,
  hashSessionId,
  randomBase64Url,
  sealOAuthTransaction,
  sha256Hex,
  signSessionCookieValue,
  unsealOAuthTransaction,
  utf8ByteLength,
  verifySignedSessionCookieValue,
} from './crypto';

const GOOGLE_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const TOKEN_EXCHANGE_TIMEOUT_MS = 15000;

export const USER_SESSION_COOKIE_NAME = 'zoya_user_session';
export const OAUTH_TX_COOKIE_NAME = 'zoya_oauth_tx';

export const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days
export const OAUTH_TX_TTL_SECONDS = 60 * 10; // 10 minutes
export const DEFAULT_OAUTH_RETURN_TO = '/account';
export const PURCHASE_RESUME_RETURN_TO = '/?resume_purchase=1#pricing';

const ALLOWED_OAUTH_RETURN_PATHS = new Set<string>([
  '/',
  '/#pricing',
  PURCHASE_RESUME_RETURN_TO,
  '/account',
  '/about',
  '/contact',
  '/privacy',
  '/terms',
  '/refund',
  '/delivery',
]);

/**
 * Strictly allowlists same-origin relative return targets for OAuth callbacks.
 * Rejects external URLs, protocol-relative paths, control characters, and unknown paths.
 */
export function sanitizeOAuthReturnTo(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > 128 ||
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.includes('\\') ||
    /[\s\r\n\0]/.test(trimmed)
  ) {
    return null;
  }
  return ALLOWED_OAUTH_RETURN_PATHS.has(trimmed) ? trimmed : null;
}

export function buildOAuthErrorRedirectUrl(
  errorCode: string | undefined,
  returnTo?: string | null
): string {
  const safeCode = encodeURIComponent(errorCode || 'auth_failed');
  if (returnTo === PURCHASE_RESUME_RETURN_TO) {
    return `/?auth_error=${safeCode}&resume_purchase=1#pricing`;
  }
  return `/?auth_error=${safeCode}`;
}

export class WorkerUserAuthConfigError extends Error {
  public readonly status = 503;
  public readonly code = 'OAUTH_NOT_CONFIGURED';

  constructor(message: string) {
    super(message);
    this.name = 'WorkerUserAuthConfigError';
  }
}

export class WorkerUserAuthStorageError extends Error {
  public readonly status = 503;
  public readonly code = 'STORAGE_UNAVAILABLE';

  constructor(message: string, public readonly cause?: unknown) {
    super(message);
    this.name = 'WorkerUserAuthStorageError';
  }
}

export interface GoogleOAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUriOverride: string | null;
  sessionSecret: string;
}

export interface ZoyaUserRecord {
  id: string; // Immutable Google `sub`
  googleSub: string;
  email: string;
  emailVerified: boolean;
  name: string;
  picture: string | null;
  provider: 'google';
  createdAt: string;
  updatedAt: string;
  lastLoginAt: string;
}

export interface ZoyaUserSessionRecord {
  sessionIdHash: string;
  userSub: string;
  email: string;
  createdAt: string;
  expiresAt: string;
  lastSeenAt: string;
  revoked: boolean;
  userAgentHash: string | null;
}

export function getGoogleOAuthConfigStatus(env: Partial<WorkerEnv>): {
  configured: boolean;
  missing: string[];
} {
  const missing: string[] = [];
  const clientId = String(env.GOOGLE_CLIENT_ID || '').trim();
  const clientSecret = String(env.GOOGLE_CLIENT_SECRET || '').trim();
  const sessionSecret = String(env.SESSION_SECRET || '').trim();

  if (!clientId) missing.push('GOOGLE_CLIENT_ID');
  if (!clientSecret) missing.push('GOOGLE_CLIENT_SECRET');
  if (!sessionSecret || utf8ByteLength(sessionSecret) < 32) {
    missing.push('SESSION_SECRET');
  }

  return {
    configured: missing.length === 0,
    missing,
  };
}

export function getGoogleOAuthConfig(env: Partial<WorkerEnv>): GoogleOAuthConfig {
  const status = getGoogleOAuthConfigStatus(env);
  if (!status.configured) {
    throw new WorkerUserAuthConfigError(
      'Google sign-in is not yet configured on the server. Required environment variables must be set by the site administrator.'
    );
  }

  const redirectUriOverride = String(env.GOOGLE_REDIRECT_URI || '').trim() || null;

  return {
    clientId: String(env.GOOGLE_CLIENT_ID || '').trim(),
    clientSecret: String(env.GOOGLE_CLIENT_SECRET || '').trim(),
    redirectUriOverride,
    sessionSecret: String(env.SESSION_SECRET || '').trim(),
  };
}

function getSessionSecretOrNull(env: Partial<WorkerEnv>): string | null {
  const raw = String(env.SESSION_SECRET || '').trim();
  if (!raw || utf8ByteLength(raw) < 32) {
    return null;
  }
  return raw;
}

/**
 * Resolves the canonical request origin (scheme + host) from the authoritative Web Request URL.
 * Avoids trusting spoofable `x-forwarded-host` / `host` headers for CSRF, CORS, and redirect_uri checks.
 */
export function resolveWorkerRequestOrigin(
  request: Request,
  env?: Partial<WorkerEnv>
): string {
  try {
    const url = new URL(request.url);
    if (url.origin && url.origin !== 'null') {
      return url.origin.replace(/\/+$/, '');
    }
  } catch {
    // Fallback below if request.url is malformed
  }

  return String(env?.PUBLIC_SITE_URL || 'https://zoya.voicehq.workers.dev').replace(/\/+$/, '');
}

export function isHttpsRequest(request: Request, env?: Partial<WorkerEnv>): boolean {
  return resolveWorkerRequestOrigin(request, env).startsWith('https://');
}

export function isEmbeddedPreviewHost(request: Request, env?: Partial<WorkerEnv>): boolean {
  return resolveWorkerRequestOrigin(request, env).toLowerCase().includes('.run.app');
}

export function resolveGoogleRedirectUri(
  request: Request,
  override: string | null,
  env?: Partial<WorkerEnv>
): string {
  if (override) {
    return override;
  }
  const origin = resolveWorkerRequestOrigin(request, env);
  return `${origin}/api/auth/google/callback`;
}

export function parseRequestCookies(request: Request): Record<string, string> {
  const result: Record<string, string> = {};
  const rawCookie = request.headers.get('cookie');
  if (!rawCookie) return result;

  for (const part of rawCookie.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (name) {
      result[name] = value;
    }
  }
  return result;
}

function buildCookieString(
  name: string,
  value: string,
  options: {
    maxAge: number;
    secure: boolean;
    sameSite: 'Lax' | 'None' | 'Strict';
    path?: string;
  }
): string {
  const parts = [
    `${name}=${value}`,
    `Path=${options.path || '/'}`,
    'HttpOnly',
    `SameSite=${options.sameSite}`,
    `Max-Age=${options.maxAge}`,
  ];
  if (options.secure) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export function setOAuthTxCookie(
  request: Request,
  headers: Headers,
  sealedValue: string,
  mode: 'redirect' | 'popup',
  env?: Partial<WorkerEnv>
): void {
  const secure = isHttpsRequest(request, env);
  const sameSite: 'Lax' | 'None' =
    secure && (mode === 'popup' || isEmbeddedPreviewHost(request, env)) ? 'None' : 'Lax';

  headers.append(
    'Set-Cookie',
    buildCookieString(OAUTH_TX_COOKIE_NAME, sealedValue, {
      maxAge: OAUTH_TX_TTL_SECONDS,
      secure,
      sameSite,
    })
  );
}

export function clearOAuthTxCookie(
  request: Request,
  headers: Headers,
  env?: Partial<WorkerEnv>
): void {
  const secure = isHttpsRequest(request, env);
  const sameSite: 'Lax' | 'None' = secure && isEmbeddedPreviewHost(request, env) ? 'None' : 'Lax';

  headers.append(
    'Set-Cookie',
    buildCookieString(OAUTH_TX_COOKIE_NAME, '', {
      maxAge: 0,
      secure,
      sameSite,
    })
  );
}

export function setUserSessionCookie(
  request: Request,
  headers: Headers,
  signedValue: string,
  env?: Partial<WorkerEnv>
): void {
  const secure = isHttpsRequest(request, env);
  const sameSite: 'Lax' | 'None' = secure && isEmbeddedPreviewHost(request, env) ? 'None' : 'Lax';

  headers.append(
    'Set-Cookie',
    buildCookieString(USER_SESSION_COOKIE_NAME, signedValue, {
      maxAge: SESSION_TTL_SECONDS,
      secure,
      sameSite,
    })
  );
}

export function clearUserSessionCookie(
  request: Request,
  headers: Headers,
  env?: Partial<WorkerEnv>
): void {
  const secure = isHttpsRequest(request, env);
  const sameSite: 'Lax' | 'None' = secure && isEmbeddedPreviewHost(request, env) ? 'None' : 'Lax';

  headers.append(
    'Set-Cookie',
    buildCookieString(USER_SESSION_COOKIE_NAME, '', {
      maxAge: 0,
      secure,
      sameSite,
    })
  );
}

/**
 * Strict same-origin CSRF check for browser state-changing endpoints.
 * When `options.requireOriginOrReferer` is true (cookie-authenticated browser mutations),
 * requests lacking both `Origin` and `Referer` are rejected unless `Sec-Fetch-Site: same-origin` is present.
 */
export function verifySameOriginRequest(
  request: Request,
  env?: Partial<WorkerEnv>,
  options?: { requireOriginOrReferer?: boolean }
): boolean {
  const expectedOrigin = resolveWorkerRequestOrigin(request, env).replace(/\/+$/, '');
  const originHeader = (request.headers.get('origin') || '').trim();
  const refererHeader = (request.headers.get('referer') || '').trim();
  const secFetchSite = (request.headers.get('sec-fetch-site') || '').trim().toLowerCase();

  if (secFetchSite && secFetchSite !== 'same-origin') {
    return false;
  }

  if (originHeader) {
    return originHeader.replace(/\/+$/, '') === expectedOrigin;
  }
  if (refererHeader) {
    try {
      const refOrigin = new URL(refererHeader).origin;
      return refOrigin.replace(/\/+$/, '') === expectedOrigin;
    } catch {
      return false;
    }
  }

  if (options?.requireOriginOrReferer) {
    return secFetchSite === 'same-origin';
  }

  return true;
}

/**
 * Applies strict security & caching headers for authenticated user endpoints.
 * Never sets wildcard CORS on cookie-authenticated routes.
 */
export function applyWorkerAuthSecurityHeaders(
  request: Request,
  headers: Headers,
  env?: Partial<WorkerEnv>
): void {
  headers.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  headers.set('Pragma', 'no-cache');
  headers.set('Expires', '0');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  headers.set('Vary', 'Origin, Cookie');

  const expectedOrigin = resolveWorkerRequestOrigin(request, env).replace(/\/+$/, '');
  const reqOrigin = (request.headers.get('origin') || '').trim();
  if (reqOrigin && reqOrigin.replace(/\/+$/, '') === expectedOrigin) {
    headers.set('Access-Control-Allow-Origin', reqOrigin);
    headers.set('Access-Control-Allow-Credentials', 'true');
    headers.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    headers.set('Access-Control-Allow-Headers', 'Content-Type, Accept');
  }
}

export async function createGoogleAuthorizationStart(
  request: Request,
  mode: 'redirect' | 'popup',
  env: Partial<WorkerEnv>,
  nowMs = Date.now(),
  returnTo?: string | null
): Promise<{
  authorizationUrl: string;
  sealedTxCookie: string;
}> {
  const config = getGoogleOAuthConfig(env);
  const redirectUri = resolveGoogleRedirectUri(request, config.redirectUriOverride, env);
  const { state, nonce, codeVerifier, codeChallenge } = await generateOAuthSecurityParams();
  const nowSec = Math.floor(nowMs / 1000);
  const safeReturnTo = sanitizeOAuthReturnTo(returnTo);

  const txPayload: OAuthTransactionPayload = {
    state,
    nonce,
    codeVerifier,
    redirectUri,
    mode,
    ...(safeReturnTo ? { returnTo: safeReturnTo } : {}),
    createdAt: nowSec,
    exp: nowSec + OAUTH_TX_TTL_SECONDS,
  };

  const sealedTxCookie = await sealOAuthTransaction(txPayload, config.sessionSecret);

  const params = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'openid email profile',
    state,
    nonce,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    prompt: 'select_account',
  });

  return {
    authorizationUrl: `${GOOGLE_AUTH_ENDPOINT}?${params.toString()}`,
    sealedTxCookie,
  };
}

export async function exchangeGoogleAuthorizationCode(
  params: {
    code: string;
    codeVerifier: string;
    redirectUri: string;
    clientId: string;
    clientSecret: string;
  },
  options?: { fetchFn?: FetchLike }
): Promise<{ idToken: string }> {
  const formBody = new URLSearchParams({
    code: params.code,
    client_id: params.clientId,
    client_secret: params.clientSecret,
    redirect_uri: params.redirectUri,
    grant_type: 'authorization_code',
    code_verifier: params.codeVerifier,
  });

  const fetchImpl = options?.fetchFn ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const timeoutSignal =
    typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(TOKEN_EXCHANGE_TIMEOUT_MS)
      : undefined;

  const tokenRes = await fetchImpl(GOOGLE_TOKEN_ENDPOINT, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: formBody.toString(),
    ...(timeoutSignal ? { signal: timeoutSignal } : {}),
  });

  const tokenData = (await tokenRes.json().catch(() => ({}))) as {
    id_token?: string;
    error?: string;
    error_description?: string;
  };

  if (!tokenRes.ok || !tokenData.id_token) {
    throw new Error(
      tokenData.error_description || tokenData.error || 'Google token exchange failed.'
    );
  }

  return { idToken: tokenData.id_token };
}

export async function upsertGoogleUser(
  firestore: WorkerFirestoreAdapter | null,
  identity: VerifiedGoogleIdentity,
  nowMs = Date.now()
): Promise<ZoyaUserRecord> {
  if (!firestore) {
    throw new WorkerUserAuthStorageError(
      'Account database (Cloud Firestore) is unavailable. Could not save user account.'
    );
  }

  try {
    const nowIso = new Date(nowMs).toISOString();

    return await firestore.runTransaction(async (tx) => {
      const existingSnap = await tx.get('users', identity.sub);
      const existingData = existingSnap.exists ? existingSnap.data : undefined;

      const userRecord: ZoyaUserRecord = {
        id: identity.sub,
        googleSub: identity.sub,
        email: identity.email,
        emailVerified: identity.emailVerified,
        name: identity.name,
        picture: identity.picture,
        provider: 'google',
        createdAt:
          existingData && typeof existingData.createdAt === 'string'
            ? existingData.createdAt
            : nowIso,
        updatedAt: nowIso,
        lastLoginAt: nowIso,
      };

      tx.set('users', identity.sub, userRecord);
      return userRecord;
    });
  } catch (err) {
    if (err instanceof WorkerUserAuthStorageError) {
      throw err;
    }
    throw new WorkerUserAuthStorageError(
      'Account database (Cloud Firestore) is unavailable. Could not save user account.',
      err
    );
  }
}

export async function createUserSession(
  firestore: WorkerFirestoreAdapter | null,
  user: ZoyaUserRecord,
  request: Request,
  sessionSecret: string,
  nowMs = Date.now()
): Promise<{ signedCookie: string; session: ZoyaUserSessionRecord }> {
  if (!firestore) {
    throw new WorkerUserAuthStorageError(
      'Session database (Cloud Firestore) is unavailable. Could not create user session.'
    );
  }

  const sessionId = randomBase64Url(32);
  const sessionIdHash = await hashSessionId(sessionId);
  const nowIso = new Date(nowMs).toISOString();
  const expiresAtIso = new Date(nowMs + SESSION_TTL_SECONDS * 1000).toISOString();

  const rawUa = request.headers.get('user-agent') || '';
  const userAgentHash = rawUa ? (await sha256Hex(rawUa)).slice(0, 32) : null;

  const sessionRecord: ZoyaUserSessionRecord = {
    sessionIdHash,
    userSub: user.googleSub,
    email: user.email,
    createdAt: nowIso,
    expiresAt: expiresAtIso,
    lastSeenAt: nowIso,
    revoked: false,
    userAgentHash,
  };

  try {
    await firestore.setDocumentById('user_sessions', sessionIdHash, sessionRecord);
  } catch (err) {
    throw new WorkerUserAuthStorageError(
      'Session database (Cloud Firestore) is unavailable. Could not create user session.',
      err
    );
  }

  return {
    signedCookie: await signSessionCookieValue(sessionId, sessionSecret),
    session: sessionRecord,
  };
}

export async function getAuthenticatedUserFromRequest(
  request: Request,
  env: Partial<WorkerEnv>,
  firestore: WorkerFirestoreAdapter | null,
  ctx?: WorkerExecutionContext,
  nowMs = Date.now()
): Promise<{
  authenticated: boolean;
  user: ZoyaUserRecord | null;
  sessionIdHash: string | null;
  hadCookie: boolean;
  storageUnavailable?: boolean;
}> {
  const cookies = parseRequestCookies(request);
  const rawCookie = cookies[USER_SESSION_COOKIE_NAME];
  if (!rawCookie) {
    return { authenticated: false, user: null, sessionIdHash: null, hadCookie: false };
  }

  const sessionSecret = getSessionSecretOrNull(env);
  if (!sessionSecret) {
    return { authenticated: false, user: null, sessionIdHash: null, hadCookie: true };
  }

  const sessionId = await verifySignedSessionCookieValue(rawCookie, sessionSecret);
  if (!sessionId) {
    return { authenticated: false, user: null, sessionIdHash: null, hadCookie: true };
  }

  if (!firestore) {
    return {
      authenticated: false,
      user: null,
      sessionIdHash: null,
      hadCookie: true,
      storageUnavailable: true,
    };
  }

  const sessionIdHash = await hashSessionId(sessionId);

  try {
    const sessionSnap = await firestore.getDocumentById('user_sessions', sessionIdHash);
    if (!sessionSnap.exists || !sessionSnap.data) {
      return { authenticated: false, user: null, sessionIdHash: null, hadCookie: true };
    }

    const sessionData = sessionSnap.data as Partial<ZoyaUserSessionRecord>;
    if (sessionData.revoked === true || !sessionData.userSub || !sessionData.expiresAt) {
      return { authenticated: false, user: null, sessionIdHash: null, hadCookie: true };
    }

    const expiresMs = Date.parse(sessionData.expiresAt);
    if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
      const cleanupPromise = firestore
        .deleteDocumentById('user_sessions', sessionIdHash)
        .catch(() => {});
      if (ctx) {
        ctx.waitUntil(cleanupPromise);
      }
      return { authenticated: false, user: null, sessionIdHash: null, hadCookie: true };
    }

    const userSnap = await firestore.getDocumentById('users', sessionData.userSub);
    if (!userSnap.exists || !userSnap.data) {
      return { authenticated: false, user: null, sessionIdHash: null, hadCookie: true };
    }

    const rawUser = userSnap.data;
    const user: ZoyaUserRecord = {
      id: String(rawUser.id || sessionData.userSub),
      googleSub: String(rawUser.googleSub || sessionData.userSub),
      email: String(rawUser.email || ''),
      emailVerified: rawUser.emailVerified === true,
      name: String(rawUser.name || ''),
      picture: typeof rawUser.picture === 'string' ? rawUser.picture : null,
      provider: 'google',
      createdAt: String(rawUser.createdAt || ''),
      updatedAt: String(rawUser.updatedAt || ''),
      lastLoginAt: String(rawUser.lastLoginAt || ''),
    };

    return {
      authenticated: true,
      user,
      sessionIdHash,
      hadCookie: true,
    };
  } catch {
    return {
      authenticated: false,
      user: null,
      sessionIdHash: null,
      hadCookie: true,
      storageUnavailable: true,
    };
  }
}

export async function invalidateUserSessionFromRequest(
  request: Request,
  responseHeaders: Headers,
  env: Partial<WorkerEnv>,
  firestore: WorkerFirestoreAdapter | null
): Promise<{ invalidated: boolean }> {
  const cookies = parseRequestCookies(request);
  const rawCookie = cookies[USER_SESSION_COOKIE_NAME];
  const sessionSecret = getSessionSecretOrNull(env);

  clearUserSessionCookie(request, responseHeaders, env);

  if (!rawCookie || !sessionSecret || !firestore) {
    return { invalidated: false };
  }

  const sessionId = await verifySignedSessionCookieValue(rawCookie, sessionSecret);
  if (!sessionId) {
    return { invalidated: false };
  }

  const sessionIdHash = await hashSessionId(sessionId);
  try {
    await firestore.deleteDocumentById('user_sessions', sessionIdHash);
    return { invalidated: true };
  } catch {
    return { invalidated: false };
  }
}

export function buildPopupCallbackHtml(options: {
  success: boolean;
  errorCode?: string;
  returnTo?: string | null;
}): string {
  const safeError = options.errorCode ? options.errorCode.replace(/[^a-z0-9_]/gi, '') : '';
  const safeReturnTo = sanitizeOAuthReturnTo(options.returnTo);
  const fallbackUrl = options.success
    ? safeReturnTo || DEFAULT_OAUTH_RETURN_TO
    : buildOAuthErrorRedirectUrl(safeError || 'auth_failed', safeReturnTo);

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <meta name="robots" content="noindex, nofollow" />
  <title>Zoya Voice Assistant Sign-In</title>
</head>
<body style="box-sizing:border-box;background:#0d0a14;color:#f4f4f5;font-family:system-ui,-apple-system,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100dvh;margin:0;padding:16px;text-align:center;">
  <p style="font-size:14px;opacity:0.85;line-height:1.5;">${options.success ? 'Sign-in complete. Returning to Zoya Voice Assistant...' : 'Unable to complete sign-in. Returning to Zoya Voice Assistant...'}</p>
  <script>
    (function () {
      try {
        if (window.opener && !window.opener.closed) {
          window.opener.postMessage(
            {
              type: 'ZOYA_AUTH_COMPLETE',
              success: ${options.success ? 'true' : 'false'},
              errorCode: ${JSON.stringify(safeError)}
            },
            window.location.origin
          );
          window.close();
          return;
        }
      } catch (e) {}
      window.location.replace(${JSON.stringify(fallbackUrl)});
    })();
  </script>
</body>
</html>`;
}
