/**
 * Pure WebCrypto authentication & OIDC primitives for Cloudflare Workers.
 * Wire-compatible with `server/userAuth.ts` (AES-256-GCM state cookies,
 * HMAC-SHA256 session cookies, PKCE S256, and RS256 Google JWKS ID token verification).
 */

import type { FetchLike } from '../firestore/auth';

const GOOGLE_JWKS_ENDPOINT = 'https://www.googleapis.com/oauth2/v3/certs';
const VALID_GOOGLE_ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com']);
const CLOCK_SKEW_SECONDS = 30;
const JWKS_FETCH_TIMEOUT_MS = 10000;
const OAUTH_TX_AAD = new TextEncoder().encode('zoya_oauth_tx_v1');

export interface OAuthTransactionPayload {
  state: string;
  nonce: string;
  codeVerifier: string;
  redirectUri: string;
  mode: 'redirect' | 'popup';
  returnTo?: string;
  createdAt: number;
  exp: number;
}

export interface VerifiedGoogleIdentity {
  sub: string;
  email: string;
  emailVerified: boolean;
  name: string;
  picture: string | null;
}

export interface WorkerJwkKey {
  kty: string;
  kid?: string;
  alg?: string;
  use?: string;
  n?: string;
  e?: string;
  [key: string]: unknown;
}

interface JwksCache {
  keys: WorkerJwkKey[];
  expiresAt: number;
}

let cachedGoogleJwks: JwksCache | null = null;
let customJwksProviderForTests: (() => Promise<WorkerJwkKey[]>) | null = null;

export function setWorkerGoogleJwksProviderForTests(
  provider: (() => Promise<WorkerJwkKey[]>) | null
): void {
  customJwksProviderForTests = provider;
  cachedGoogleJwks = null;
}

export function clearWorkerGoogleJwksCache(): void {
  cachedGoogleJwks = null;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const BASE64_CHUNK_SIZE = 0x2000;
const BASE64URL_REGEX = /^[A-Za-z0-9\-_]*$/;

export function encodeUtf8(text: string): Uint8Array {
  return textEncoder.encode(text);
}

export function decodeUtf8(bytes: Uint8Array): string {
  return textDecoder.decode(bytes);
}

export function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).byteLength;
}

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

export function encodeBase64Url(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return '';
  const parts: string[] = [];
  for (let i = 0; i < bytes.byteLength; i += BASE64_CHUNK_SIZE) {
    const slice = bytes.subarray(i, Math.min(i + BASE64_CHUNK_SIZE, bytes.byteLength));
    parts.push(String.fromCharCode(...slice));
  }
  return btoa(parts.join(''))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

export function decodeBase64Url(input: string): Uint8Array {
  if (!input) return new Uint8Array(0);
  if (!BASE64URL_REGEX.test(input)) {
    throw new Error('Invalid base64url string.');
  }
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function randomBase64Url(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return encodeBase64Url(bytes);
}

export function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = encodeUtf8(a);
  const bufB = encodeUtf8(b);
  if (bufA.byteLength !== bufB.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < bufA.byteLength; i++) {
    diff |= bufA[i] ^ bufB[i];
  }
  return diff === 0;
}

export async function sha256Bytes(input: string | Uint8Array): Promise<Uint8Array> {
  const bytes = typeof input === 'string' ? encodeUtf8(input) : input;
  const digest = await crypto.subtle.digest('SHA-256', toArrayBuffer(bytes));
  return new Uint8Array(digest);
}

export async function sha256Base64Url(input: string | Uint8Array): Promise<string> {
  return encodeBase64Url(await sha256Bytes(input));
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const bytes = await sha256Bytes(input);
  let hex = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

async function deriveAesGcmKey(secret: string, purpose: string): Promise<CryptoKey> {
  const rawKey = await sha256Bytes(`zoya_auth_v1:${purpose}:${secret}`);
  return crypto.subtle.importKey(
    'raw',
    toArrayBuffer(rawKey),
    { name: 'AES-GCM' },
    false,
    ['encrypt', 'decrypt']
  );
}

async function deriveHmacSha256Key(
  secret: string,
  purpose: string,
  usages: Array<'sign' | 'verify'>
): Promise<CryptoKey> {
  const rawKey = await sha256Bytes(`zoya_hmac_v1:${purpose}:${secret}`);
  return crypto.subtle.importKey(
    'raw',
    toArrayBuffer(rawKey),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    usages
  );
}

export async function generateOAuthSecurityParams(): Promise<{
  state: string;
  nonce: string;
  codeVerifier: string;
  codeChallenge: string;
}> {
  const state = randomBase64Url(32);
  const nonce = randomBase64Url(32);
  const codeVerifier = randomBase64Url(32);
  const codeChallenge = await sha256Base64Url(codeVerifier);

  return { state, nonce, codeVerifier, codeChallenge };
}

/**
 * Encrypts and authenticates an OAuth transaction payload (state, nonce, PKCE verifier)
 * using AES-256-GCM (`iv.authTag.ciphertext` base64url) matching `server/userAuth.ts`.
 */
export async function sealOAuthTransaction(
  payload: OAuthTransactionPayload,
  sessionSecret: string
): Promise<string> {
  const key = await deriveAesGcmKey(sessionSecret, 'oauth_tx');
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);

  const plaintext = encodeUtf8(JSON.stringify(payload));
  const encryptedBuffer = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv: toArrayBuffer(iv),
      additionalData: toArrayBuffer(OAUTH_TX_AAD),
      tagLength: 128,
    },
    key,
    toArrayBuffer(plaintext)
  );

  const combined = new Uint8Array(encryptedBuffer);
  const tagOffset = combined.byteLength - 16;
  const ciphertext = combined.subarray(0, tagOffset);
  const authTag = combined.subarray(tagOffset);

  return `${encodeBase64Url(iv)}.${encodeBase64Url(authTag)}.${encodeBase64Url(ciphertext)}`;
}

export async function unsealOAuthTransaction(
  sealed: string | null | undefined,
  sessionSecret: string,
  nowMs = Date.now()
): Promise<OAuthTransactionPayload | null> {
  if (!sealed || typeof sealed !== 'string') return null;
  const parts = sealed.split('.');
  if (parts.length !== 3) return null;

  try {
    const iv = decodeBase64Url(parts[0]);
    const authTag = decodeBase64Url(parts[1]);
    const ciphertext = decodeBase64Url(parts[2]);

    if (iv.byteLength !== 12 || authTag.byteLength !== 16 || ciphertext.byteLength === 0) {
      return null;
    }

    const combined = new Uint8Array(ciphertext.byteLength + authTag.byteLength);
    combined.set(ciphertext, 0);
    combined.set(authTag, ciphertext.byteLength);

    const key = await deriveAesGcmKey(sessionSecret, 'oauth_tx');
    const decryptedBuffer = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: toArrayBuffer(iv),
        additionalData: toArrayBuffer(OAUTH_TX_AAD),
        tagLength: 128,
      },
      key,
      toArrayBuffer(combined)
    );

    const parsed = JSON.parse(decodeUtf8(new Uint8Array(decryptedBuffer))) as OAuthTransactionPayload;

    if (
      !parsed ||
      typeof parsed.state !== 'string' ||
      typeof parsed.nonce !== 'string' ||
      typeof parsed.codeVerifier !== 'string' ||
      typeof parsed.redirectUri !== 'string' ||
      typeof parsed.exp !== 'number' ||
      (parsed.returnTo !== undefined && typeof parsed.returnTo !== 'string')
    ) {
      return null;
    }

    if (parsed.exp < Math.floor(nowMs / 1000)) {
      return null;
    }

    return parsed;
  } catch {
    return null;
  }
}

export async function signSessionCookieValue(
  sessionId: string,
  sessionSecret: string
): Promise<string> {
  const key = await deriveHmacSha256Key(sessionSecret, 'session_cookie', ['sign']);
  const sigBuffer = await crypto.subtle.sign('HMAC', key, toArrayBuffer(encodeUtf8(sessionId)));
  const sig = encodeBase64Url(new Uint8Array(sigBuffer));
  return `${sessionId}.${sig}`;
}

export async function verifySignedSessionCookieValue(
  rawCookie: string | null | undefined,
  sessionSecret: string
): Promise<string | null> {
  if (!rawCookie || typeof rawCookie !== 'string') return null;
  const parts = rawCookie.split('.');
  if (parts.length !== 2) return null;

  const [sessionId, sig] = parts;
  if (!sessionId || !sig || sessionId.length < 32 || sessionId.length > 128) {
    return null;
  }

  try {
    const sigBytes = decodeBase64Url(sig);
    if (sigBytes.byteLength !== 32) {
      return null;
    }
    const key = await deriveHmacSha256Key(sessionSecret, 'session_cookie', ['verify']);
    const ok = await crypto.subtle.verify(
      'HMAC',
      key,
      toArrayBuffer(sigBytes),
      toArrayBuffer(encodeUtf8(sessionId))
    );
    return ok ? sessionId : null;
  } catch {
    return null;
  }
}

export async function hashSessionId(sessionId: string): Promise<string> {
  return sha256Hex(`zoya_session_v1:${sessionId}`);
}

async function fetchGoogleJwks(
  forceRefresh = false,
  options?: { fetchFn?: FetchLike; nowMs?: number }
): Promise<WorkerJwkKey[]> {
  if (customJwksProviderForTests) {
    return customJwksProviderForTests();
  }

  const now = options?.nowMs ?? Date.now();
  if (!forceRefresh && cachedGoogleJwks && cachedGoogleJwks.expiresAt > now) {
    return cachedGoogleJwks.keys;
  }

  const fetchImpl = options?.fetchFn ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const timeoutSignal =
    typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(JWKS_FETCH_TIMEOUT_MS)
      : undefined;

  const response = await fetchImpl(GOOGLE_JWKS_ENDPOINT, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    ...(timeoutSignal ? { signal: timeoutSignal } : {}),
  });

  if (!response.ok) {
    throw new Error(`Failed to fetch Google OIDC public keys (HTTP ${response.status}).`);
  }

  const body = (await response.json()) as { keys?: WorkerJwkKey[] };
  if (!body || !Array.isArray(body.keys) || body.keys.length === 0) {
    throw new Error('Google JWKS response did not contain valid public keys.');
  }

  let maxAgeSec = 3600;
  const cacheControl = response.headers.get('cache-control') || '';
  const match = cacheControl.match(/max-age=(\d+)/i);
  if (match) {
    const parsed = Number(match[1]);
    if (Number.isFinite(parsed) && parsed > 60) {
      maxAgeSec = Math.min(parsed, 86400);
    }
  }

  cachedGoogleJwks = {
    keys: body.keys,
    expiresAt: now + maxAgeSec * 1000,
  };

  return body.keys;
}

/**
 * Cryptographically verifies a Google OIDC ID token using WebCrypto RSASSA-PKCS1-v1_5 + SHA-256.
 */
export async function verifyGoogleIdToken(
  idToken: string,
  expectedClientId: string,
  expectedNonce: string,
  options?: { fetchFn?: FetchLike; nowMs?: number }
): Promise<VerifiedGoogleIdentity> {
  if (!idToken || typeof idToken !== 'string') {
    throw new Error('Missing Google ID token.');
  }

  const parts = idToken.split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed Google ID token.');
  }

  const [headerB64, payloadB64, signatureB64] = parts;

  let header: { alg?: string; kid?: string; typ?: string };
  let payload: Record<string, unknown>;
  try {
    header = JSON.parse(decodeUtf8(decodeBase64Url(headerB64)));
    payload = JSON.parse(decodeUtf8(decodeBase64Url(payloadB64)));
  } catch {
    throw new Error('Failed to decode Google ID token.');
  }

  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid.trim()) {
    throw new Error('Unsupported or missing Google ID token signing algorithm/key ID.');
  }

  let keys = await fetchGoogleJwks(false, options);
  let matchingKey = keys.find(
    (k) =>
      k.kid === header.kid &&
      k.kty === 'RSA' &&
      (!k.use || k.use === 'sig') &&
      (!k.alg || k.alg === 'RS256')
  );

  if (!matchingKey) {
    keys = await fetchGoogleJwks(true, options);
    matchingKey = keys.find(
      (k) =>
        k.kid === header.kid &&
        k.kty === 'RSA' &&
        (!k.use || k.use === 'sig') &&
        (!k.alg || k.alg === 'RS256')
    );
  }

  if (!matchingKey || typeof matchingKey.n !== 'string' || typeof matchingKey.e !== 'string') {
    throw new Error('No matching Google signing key found for ID token.');
  }

  const publicKey = await crypto.subtle.importKey(
    'jwk',
    {
      kty: 'RSA',
      n: matchingKey.n,
      e: matchingKey.e,
      alg: 'RS256',
      ext: true,
    },
    {
      name: 'RSASSA-PKCS1-v1_5',
      hash: 'SHA-256',
    },
    false,
    ['verify']
  );

  let sigBytes: Uint8Array;
  try {
    sigBytes = decodeBase64Url(signatureB64);
  } catch {
    throw new Error('Google ID token signature verification failed.');
  }

  const signingInput = encodeUtf8(`${headerB64}.${payloadB64}`);
  const isSignatureValid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    publicKey,
    toArrayBuffer(sigBytes),
    toArrayBuffer(signingInput)
  );

  if (!isSignatureValid) {
    throw new Error('Google ID token signature verification failed.');
  }

  const iss = typeof payload.iss === 'string' ? payload.iss : '';
  if (!VALID_GOOGLE_ISSUERS.has(iss)) {
    throw new Error('Google ID token issuer is invalid.');
  }

  const aud = payload.aud;
  const audValid =
    typeof aud === 'string'
      ? aud === expectedClientId
      : Array.isArray(aud) && aud.includes(expectedClientId);
  if (!audValid) {
    throw new Error('Google ID token audience mismatch.');
  }

  const nowSec = Math.floor((options?.nowMs ?? Date.now()) / 1000);
  const exp = typeof payload.exp === 'number' ? payload.exp : 0;
  if (!exp || exp + CLOCK_SKEW_SECONDS < nowSec) {
    throw new Error('Google ID token has expired.');
  }

  const nbf = typeof payload.nbf === 'number' ? payload.nbf : null;
  if (nbf !== null && nbf - CLOCK_SKEW_SECONDS > nowSec) {
    throw new Error('Google ID token is not yet valid.');
  }

  const tokenNonce = typeof payload.nonce === 'string' ? payload.nonce : '';
  if (!tokenNonce || !expectedNonce || !timingSafeStringEqual(tokenNonce, expectedNonce)) {
    throw new Error('Google ID token nonce mismatch.');
  }

  const sub = typeof payload.sub === 'string' ? payload.sub.trim() : '';
  if (!sub || !/^[a-zA-Z0-9._-]{4,128}$/.test(sub)) {
    throw new Error('Google ID token missing valid account subject identifier.');
  }

  const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
  if (!email || !email.includes('@')) {
    throw new Error('Google ID token missing valid email address.');
  }

  const emailVerified = payload.email_verified === true;
  if (!emailVerified) {
    throw new Error('Google account email is not verified.');
  }

  const rawName = typeof payload.name === 'string' ? payload.name.trim() : '';
  const name = rawName.slice(0, 120) || email.split('@')[0];

  const rawPicture = typeof payload.picture === 'string' ? payload.picture.trim() : '';
  const picture =
    rawPicture && /^https:\/\/[a-zA-Z0-9.-]+\//.test(rawPicture)
      ? rawPicture.slice(0, 500)
      : null;

  return {
    sub,
    email,
    emailVerified,
    name,
    picture,
  };
}
