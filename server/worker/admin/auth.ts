/**
 * Cloudflare Worker Admin Authentication & Security Headers module.
 * Uses pure WebCrypto HS256 JWT (`base64url(header).base64url(payload).sig`),
 * 2-hour session expiration, `ZOYA_ADMIN_PIN` / `ADMIN_JWT_SECRET` fail-closed validation,
 * optional legacy `ADMIN_PASSWORD` fallback, and strict same-origin `zoya_admin_token` cookie handling.
 */

import {
  decodeBase64Url,
  decodeUtf8,
  encodeBase64Url,
  encodeUtf8,
  timingSafeStringEqual,
  utf8ByteLength,
} from '../auth/crypto';
import { isHttpsRequest, resolveWorkerRequestOrigin } from '../auth/userAuth';
import type { WorkerEnv } from '../types';

export class AdminAuthConfigurationError extends Error {
  public readonly status = 500;
  public readonly code = 'ADMIN_AUTH_NOT_CONFIGURED';

  constructor(message: string) {
    super(message);
    this.name = 'AdminAuthConfigurationError';
  }
}

export interface AdminUser {
  email: string;
  role: 'admin';
  name: string;
}

export interface ExtractedAdminAuthToken {
  token: string | null;
  source: 'bearer' | 'cookie' | null;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

export function getAdminPin(env: Partial<WorkerEnv>): string {
  const envPin = env.ZOYA_ADMIN_PIN;
  const cleanPin = envPin !== undefined && envPin !== null ? String(envPin).trim() : '';
  if (!cleanPin) {
    throw new AdminAuthConfigurationError(
      'Admin authentication is not configured on the server: ZOYA_ADMIN_PIN environment variable is required.'
    );
  }
  return cleanPin;
}

export function getAdminJwtSecret(env: Partial<WorkerEnv>): string {
  const envSecret = env.ADMIN_JWT_SECRET;
  const cleanSecret =
    envSecret !== undefined && envSecret !== null ? String(envSecret).trim() : '';

  if (
    !cleanSecret ||
    utf8ByteLength(cleanSecret) < 16 ||
    cleanSecret.startsWith('CHANGE_ME')
  ) {
    throw new AdminAuthConfigurationError(
      'Admin JWT signing is not configured on the server: ADMIN_JWT_SECRET environment variable (minimum 16 bytes, 32+ recommended) is required.'
    );
  }

  return cleanSecret;
}

async function importHmacKey(secret: string, usages: Array<'sign' | 'verify'>): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    toArrayBuffer(encodeUtf8(secret)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    usages
  );
}

/**
 * Creates a signed stateless HS256 token: base64url(header).base64url(payload).signature
 * Compatible byte-for-byte with `server/auth.ts`.
 */
export async function createAdminToken(
  user: AdminUser,
  env: Partial<WorkerEnv>,
  nowMs = Date.now()
): Promise<string> {
  const jwtSecret = getAdminJwtSecret(env);
  const nowSec = Math.floor(nowMs / 1000);

  const header = encodeBase64Url(encodeUtf8(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const payload = encodeBase64Url(
    encodeUtf8(
      JSON.stringify({
        email: user.email,
        role: user.role,
        name: user.name,
        iat: nowSec,
        exp: nowSec + 60 * 60 * 2, // 2-hour session expiration
      })
    )
  );

  const signingInput = `${header}.${payload}`;
  const key = await importHmacKey(jwtSecret, ['sign']);
  const sigBuf = await crypto.subtle.sign('HMAC', key, toArrayBuffer(encodeUtf8(signingInput)));
  const signature = encodeBase64Url(new Uint8Array(sigBuf));

  return `${signingInput}.${signature}`;
}

/**
 * Verifies an admin HS256 JWT token and returns the AdminUser payload if valid.
 * Propagates AdminAuthConfigurationError if ADMIN_JWT_SECRET is missing or invalid.
 */
export async function verifyAdminToken(
  token: string | null | undefined,
  env: Partial<WorkerEnv>,
  nowMs = Date.now()
): Promise<AdminUser | null> {
  if (!token) return null;

  const jwtSecret = getAdminJwtSecret(env);

  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;

    const [header, payload, signature] = parts;
    if (!header || !payload || !signature) return null;

    const key = await importHmacKey(jwtSecret, ['sign']);
    const expectedBuf = await crypto.subtle.sign(
      'HMAC',
      key,
      toArrayBuffer(encodeUtf8(`${header}.${payload}`))
    );
    const expectedSignature = encodeBase64Url(new Uint8Array(expectedBuf));

    if (!timingSafeStringEqual(signature, expectedSignature)) {
      return null;
    }

    const decoded = JSON.parse(decodeUtf8(decodeBase64Url(payload))) as {
      exp?: unknown;
      role?: unknown;
      email?: unknown;
      name?: unknown;
    };

    const nowSec = Math.floor(nowMs / 1000);
    if (typeof decoded.exp !== 'number' || decoded.exp < nowSec) {
      return null; // Expired
    }

    if (decoded.role !== 'admin') {
      return null;
    }

    return {
      email: typeof decoded.email === 'string' && decoded.email ? decoded.email : 'admin@zoya.ai',
      role: 'admin',
      name:
        typeof decoded.name === 'string' && decoded.name ? decoded.name : 'Administrator',
    };
  } catch (err) {
    if (err instanceof AdminAuthConfigurationError) {
      throw err;
    }
    return null;
  }
}

export function authenticateAdminPin(
  pin: unknown,
  env: Partial<WorkerEnv>
): AdminUser | null {
  if (pin === undefined || pin === null) return null;
  const targetPin = getAdminPin(env);
  const cleanPin = String(pin).trim();
  if (!cleanPin) return null;

  if (timingSafeStringEqual(cleanPin, targetPin)) {
    return {
      email: 'admin@zoya.ai',
      role: 'admin',
      name: 'Riyajul (Administrator)',
    };
  }

  return null;
}

export function authenticateAdmin(
  email: string,
  password: string,
  env: Partial<WorkerEnv>
): AdminUser | null {
  const pinMatch = authenticateAdminPin(password, env);
  if (pinMatch) {
    return pinMatch;
  }

  const targetPassword = String(env.ADMIN_PASSWORD || '').trim();
  if (!targetPassword || !password) {
    return null;
  }

  if (timingSafeStringEqual(password, targetPassword)) {
    return {
      email: email?.trim().toLowerCase() || 'riyajulansari113b@gmail.com',
      role: 'admin',
      name: 'Riyajul (Administrator)',
    };
  }

  return null;
}

/**
 * Extracts Bearer token from Authorization header or `zoya_admin_token` cookie.
 * If both a Bearer header and a cookie are present and Bearer is invalid/expired
 * while the cookie is valid, falls back to the valid cookie token.
 */
export async function extractAdminAuthTokenDetails(
  request: Request,
  env: Partial<WorkerEnv>,
  nowMs = Date.now()
): Promise<ExtractedAdminAuthToken> {
  let bearerCandidate: string | null = null;
  const authHeader = request.headers.get('authorization');
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const bearer = authHeader.substring(7).trim();
    if (bearer && bearer !== 'cookie-session') {
      bearerCandidate = bearer;
      if (await verifyAdminToken(bearerCandidate, env, nowMs)) {
        return { token: bearerCandidate, source: 'bearer' };
      }
    }
  }

  let cookieCandidate: string | null = null;
  const rawCookie = request.headers.get('cookie');
  if (rawCookie) {
    for (const part of rawCookie.split(';')) {
      const trimmed = part.trim();
      if (trimmed.startsWith('zoya_admin_token=')) {
        const val = trimmed.substring('zoya_admin_token='.length).trim();
        if (val && val !== 'cookie-session') {
          cookieCandidate = val;
          if (await verifyAdminToken(cookieCandidate, env, nowMs)) {
            return { token: cookieCandidate, source: 'cookie' };
          }
        }
      }
    }
  }

  if (bearerCandidate) {
    return { token: bearerCandidate, source: 'bearer' };
  }
  if (cookieCandidate) {
    return { token: cookieCandidate, source: 'cookie' };
  }
  return { token: null, source: null };
}

export function applyAdminSecurityHeaders(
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
    headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    headers.set(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, x-filename, Accept, X-Requested-With'
    );
  }
}

export function buildAdminSessionCookie(
  request: Request,
  tokenValue: string,
  maxAgeSeconds: number,
  env?: Partial<WorkerEnv>
): string {
  const secure = isHttpsRequest(request, env);
  const parts = [
    `zoya_admin_token=${tokenValue}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (secure) {
    parts.push('Secure');
  }
  return parts.join('; ');
}
