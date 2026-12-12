/**
 * Cloudflare Workers-compatible Google Service Account OAuth2 (RS256) token provider
 * using Web Crypto (`crypto.subtle`) and standard `fetch`, with isolate-level token/key caching.
 */

export interface FirestoreEnvRecord {
  FIREBASE_SERVICE_ACCOUNT_JSON?: string;
  FIREBASE_PROJECT_ID?: string;
  FIREBASE_CLIENT_EMAIL?: string;
  FIREBASE_PRIVATE_KEY?: string;
  FIRESTORE_DATABASE_ID?: string;
  ZOYA_ENVIRONMENT?: string;
}

export const TARGET_FIREBASE_PROJECT_ID = 'zoya-updates';
export const STAGING_FIREBASE_PROJECT_ID = 'zoya-updates-staging';
export const TARGET_FIRESTORE_DATABASE_ID = '(default)';
export const TARGET_FIRESTORE_REGION = 'asia-south2';

const GOOGLE_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FIRESTORE_OAUTH_SCOPE = 'https://www.googleapis.com/auth/datastore';
const TOKEN_REFRESH_BUFFER_SECONDS = 300;
const MAX_CACHED_TOKEN_TTL_SECONDS = 86400;
const DEFAULT_OAUTH_TIMEOUT_MS = 15000;

export interface FirestoreServiceAccountCredentials {
  projectId: string;
  databaseId: string;
  clientEmail: string;
  privateKey: string;
}

export type FetchLike = typeof fetch;

function stripSurroundingQuotes(val: string): string {
  const trimmed = val.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function isStagingEnvironment(env: Partial<FirestoreEnvRecord>): boolean {
  return stripSurroundingQuotes(String(env.ZOYA_ENVIRONMENT || '')).toLowerCase() === 'staging';
}

function extractProjectIdFromServiceAccountEmail(clientEmail: string): string | null {
  const normalized = clientEmail.trim().toLowerCase();
  const iamMatch = normalized.match(/@([^.@]+)\.iam\.gserviceaccount\.com$/);
  if (iamMatch && iamMatch[1]) {
    return iamMatch[1];
  }
  const appspotMatch = normalized.match(/^([^@]+)@appspot\.gserviceaccount\.com$/);
  if (appspotMatch && appspotMatch[1]) {
    return appspotMatch[1];
  }
  return null;
}

function isValidStagingFirebaseProject(
  configuredProjectId: string,
  resolvedProjectId: string,
  clientEmail: string
): boolean {
  if (!configuredProjectId || !resolvedProjectId) {
    return false;
  }
  // Explicitly reject production project and every non-staging project ID
  if (
    configuredProjectId === TARGET_FIREBASE_PROJECT_ID ||
    resolvedProjectId === TARGET_FIREBASE_PROJECT_ID ||
    configuredProjectId !== STAGING_FIREBASE_PROJECT_ID ||
    resolvedProjectId !== STAGING_FIREBASE_PROJECT_ID
  ) {
    return false;
  }
  if (resolvedProjectId !== configuredProjectId) {
    return false;
  }
  const emailProjectId = extractProjectIdFromServiceAccountEmail(clientEmail);
  if (
    emailProjectId !== null &&
    (emailProjectId === TARGET_FIREBASE_PROJECT_ID ||
      emailProjectId !== STAGING_FIREBASE_PROJECT_ID ||
      emailProjectId !== configuredProjectId)
  ) {
    return false;
  }
  return true;
}

export function resolveCanonicalProjectId(
  candidate: string | undefined,
  defaultProjectId: string = TARGET_FIREBASE_PROJECT_ID
): string {
  const cleaned = stripSurroundingQuotes(String(candidate || ''));
  if (!cleaned || cleaned === 'distinguished-arena-4wr9b') {
    return defaultProjectId;
  }
  return cleaned;
}

export function resolveCanonicalDatabaseId(candidate: string | undefined): string {
  const cleaned = stripSurroundingQuotes(String(candidate || ''));
  if (
    !cleaned ||
    cleaned === '(default)' ||
    cleaned.startsWith('ai-studio-') ||
    cleaned.includes('distinguished-arena')
  ) {
    return TARGET_FIRESTORE_DATABASE_ID;
  }
  return cleaned;
}

function decodeBase64Utf8(base64: string): string {
  const normalized = base64.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

function parseServiceAccountJsonString(rawInput: string): Record<string, unknown> | null {
  const unquoted = stripSurroundingQuotes(rawInput);
  if (!unquoted) return null;

  const candidates: string[] = [];
  if (unquoted.startsWith('{')) {
    candidates.push(unquoted);
  } else {
    try {
      const decoded = decodeBase64Utf8(unquoted).trim();
      if (decoded.startsWith('{')) {
        candidates.push(decoded);
      }
    } catch {
      // Ignore base64 decode errors
    }
    candidates.push(unquoted);
  }

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object') {
        return parsed as Record<string, unknown>;
      }
    } catch {
      try {
        const escapedNewlines = candidate.replace(/\r?\n/g, '\\n');
        const parsed = JSON.parse(escapedNewlines);
        if (parsed && typeof parsed === 'object') {
          return parsed as Record<string, unknown>;
        }
      } catch {
        // Continue to next candidate
      }
    }
  }
  return null;
}

/**
 * Resolves Firebase Service Account credentials from Worker env bindings
 * (or equivalent env object), preserving canonical `zoya-updates/(default)` routing
 * in production while strictly isolating staging (`ZOYA_ENVIRONMENT === "staging"`)
 * to `zoya-updates-staging` (failing closed on any missing, mismatched, or production project).
 * Never logs or exposes credential fields.
 */
export function resolveWorkerServiceAccountCredentials(
  env: Partial<FirestoreEnvRecord>,
  defaultProjectId: string = TARGET_FIREBASE_PROJECT_ID
): FirestoreServiceAccountCredentials | null {
  const databaseId = resolveCanonicalDatabaseId(env.FIRESTORE_DATABASE_ID);
  const rawJson = String(env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim();
  const staging = isStagingEnvironment(env);

  if (staging) {
    const configuredProjectId = stripSurroundingQuotes(String(env.FIREBASE_PROJECT_ID || ''));
    // Fail closed immediately if env.FIREBASE_PROJECT_ID is missing, production, or non-staging
    if (
      !configuredProjectId ||
      configuredProjectId === TARGET_FIREBASE_PROJECT_ID ||
      configuredProjectId !== STAGING_FIREBASE_PROJECT_ID
    ) {
      return null;
    }

    if (rawJson.length > 0) {
      const parsed = parseServiceAccountJsonString(rawJson);
      if (!parsed) {
        return null;
      }
      const jsonProjectId =
        typeof parsed.project_id === 'string' ? stripSurroundingQuotes(parsed.project_id) : '';
      const clientEmail = stripSurroundingQuotes(String(parsed.client_email || ''));
      const privateKey = stripSurroundingQuotes(String(parsed.private_key || ''))
        .replace(/\\n/g, '\n')
        .replace(/\r\n/g, '\n')
        .trim();

      if (
        !clientEmail ||
        !privateKey.includes('PRIVATE KEY') ||
        !isValidStagingFirebaseProject(configuredProjectId, jsonProjectId, clientEmail)
      ) {
        return null;
      }

      return {
        projectId: STAGING_FIREBASE_PROJECT_ID,
        databaseId,
        clientEmail,
        privateKey,
      };
    }

    const clientEmail = stripSurroundingQuotes(String(env.FIREBASE_CLIENT_EMAIL || ''));
    const privateKey = stripSurroundingQuotes(String(env.FIREBASE_PRIVATE_KEY || ''))
      .replace(/\\n/g, '\n')
      .replace(/\r\n/g, '\n')
      .trim();

    if (
      !clientEmail ||
      !privateKey.includes('PRIVATE KEY') ||
      !isValidStagingFirebaseProject(configuredProjectId, configuredProjectId, clientEmail)
    ) {
      return null;
    }

    return {
      projectId: STAGING_FIREBASE_PROJECT_ID,
      databaseId,
      clientEmail,
      privateKey,
    };
  }

  if (rawJson.length > 0) {
    const parsed = parseServiceAccountJsonString(rawJson);
    if (parsed) {
      const projectId = resolveCanonicalProjectId(
        typeof parsed.project_id === 'string' ? parsed.project_id : env.FIREBASE_PROJECT_ID,
        defaultProjectId
      );
      const clientEmail = stripSurroundingQuotes(String(parsed.client_email || ''));
      const privateKey = stripSurroundingQuotes(String(parsed.private_key || ''))
        .replace(/\\n/g, '\n')
        .replace(/\r\n/g, '\n')
        .trim();

      if (projectId && clientEmail && privateKey.includes('PRIVATE KEY')) {
        return {
          projectId,
          databaseId,
          clientEmail,
          privateKey,
        };
      }
    }
  }

  const projectId = resolveCanonicalProjectId(env.FIREBASE_PROJECT_ID, defaultProjectId);
  const clientEmail = stripSurroundingQuotes(String(env.FIREBASE_CLIENT_EMAIL || ''));
  const privateKey = stripSurroundingQuotes(String(env.FIREBASE_PRIVATE_KEY || ''))
    .replace(/\\n/g, '\n')
    .replace(/\r\n/g, '\n')
    .trim();

  if (projectId && clientEmail && privateKey.includes('PRIVATE KEY')) {
    return {
      projectId,
      databaseId,
      clientEmail,
      privateKey,
    };
  }

  return null;
}

function toBase64Url(bytes: Uint8Array): string {
  const parts: string[] = [];
  const chunkSize = 0x2000;
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    parts.push(String.fromCharCode(...bytes.subarray(i, Math.min(i + chunkSize, bytes.byteLength))));
  }
  return btoa(parts.join(''))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function encodeUtf8Base64Url(text: string): string {
  return toBase64Url(new TextEncoder().encode(text));
}

function pemPkcs8ToDerBytes(pem: string): Uint8Array {
  const normalized = pem.replace(/\\n/g, '\n').replace(/\r\n/g, '\n').trim();
  const base64Body = normalized
    .replace(/-----BEGIN [A-Z0-9 ]+-----/g, '')
    .replace(/-----END [A-Z0-9 ]+-----/g, '')
    .replace(/\s+/g, '');

  if (!base64Body) {
    throw new Error('Service account private key PEM body is empty.');
  }

  const binary = atob(base64Body);
  const der = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    der[i] = binary.charCodeAt(i);
  }
  return der;
}

export async function importServiceAccountPrivateKey(pem: string): Promise<CryptoKey> {
  const derBytes = pemPkcs8ToDerBytes(pem);
  const pkcs8Buffer = derBytes.buffer.slice(
    derBytes.byteOffset,
    derBytes.byteOffset + derBytes.byteLength
  ) as ArrayBuffer;
  return crypto.subtle.importKey(
    'pkcs8',
    pkcs8Buffer,
    {
      name: 'RSASSA-PKCS1-v1_5',
      hash: 'SHA-256',
    },
    false,
    ['sign']
  );
}

export async function createServiceAccountJwtAssertion(
  creds: Pick<FirestoreServiceAccountCredentials, 'clientEmail' | 'privateKey'>,
  options?: {
    scope?: string;
    nowSec?: number;
    signingKey?: CryptoKey;
  }
): Promise<string> {
  const nowSec = options?.nowSec ?? Math.floor(Date.now() / 1000);
  const scope = options?.scope || FIRESTORE_OAUTH_SCOPE;

  const headerB64 = encodeUtf8Base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payloadB64 = encodeUtf8Base64Url(
    JSON.stringify({
      iss: creds.clientEmail,
      sub: creds.clientEmail,
      aud: GOOGLE_OAUTH_TOKEN_URL,
      scope,
      iat: nowSec,
      exp: nowSec + 3600,
    })
  );

  const signingInput = `${headerB64}.${payloadB64}`;
  const key = options?.signingKey ?? (await importServiceAccountPrivateKey(creds.privateKey));
  const signatureBuffer = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    key,
    new TextEncoder().encode(signingInput)
  );
  const signatureB64 = toBase64Url(new Uint8Array(signatureBuffer));
  return `${signingInput}.${signatureB64}`;
}

export class GoogleOAuthTokenProvider {
  private readonly creds: FirestoreServiceAccountCredentials;
  private readonly scope: string;
  private readonly fetchFn: FetchLike;
  private readonly nowMsFn: () => number;
  private readonly requestTimeoutMs: number;

  private cachedSigningKey: CryptoKey | null = null;
  private signingKeyPromise: Promise<CryptoKey> | null = null;
  private cachedToken: { token: string; expiresAtSec: number; epoch: number } | null = null;
  private lastInvalidatedToken: string | null = null;
  private inFlight: { promise: Promise<string>; epoch: number; forced: boolean } | null = null;
  private cacheEpoch = 0;

  constructor(
    creds: FirestoreServiceAccountCredentials,
    options?: {
      scope?: string;
      fetchFn?: FetchLike;
      nowMsFn?: () => number;
      requestTimeoutMs?: number;
    }
  ) {
    this.creds = creds;
    this.scope = options?.scope || FIRESTORE_OAUTH_SCOPE;
    this.fetchFn = options?.fetchFn ?? ((...args) => fetch(...args));
    this.nowMsFn = options?.nowMsFn ?? (() => Date.now());
    this.requestTimeoutMs = options?.requestTimeoutMs ?? DEFAULT_OAUTH_TIMEOUT_MS;
  }

  /**
   * Invalidates the cached OAuth token. If `staleToken` is supplied and the cache
   * has already invalidated `staleToken` or moved on to a newer token, avoids
   * thrashing the newer/in-flight refresh.
   */
  public invalidateCache(staleToken?: string): void {
    if (staleToken) {
      if (this.cachedToken && this.cachedToken.token !== staleToken) {
        return;
      }
      if (!this.cachedToken && this.lastInvalidatedToken === staleToken) {
        return;
      }
      this.lastInvalidatedToken = staleToken;
    } else {
      this.lastInvalidatedToken = null;
    }
    this.cachedToken = null;
    this.cacheEpoch += 1;
  }

  public async getAccessToken(forceRefresh = false): Promise<string> {
    const nowSec = Math.floor(this.nowMsFn() / 1000);

    if (
      !forceRefresh &&
      this.cachedToken &&
      this.cachedToken.expiresAtSec - TOKEN_REFRESH_BUFFER_SECONDS > nowSec
    ) {
      return this.cachedToken.token;
    }

    if (forceRefresh && (this.cachedToken || (this.inFlight && !this.inFlight.forced))) {
      this.invalidateCache();
    }

    if (this.inFlight && this.inFlight.epoch === this.cacheEpoch) {
      return this.inFlight.promise;
    }

    const requestEpoch = this.cacheEpoch;
    const promise = this.fetchNewAccessToken(nowSec, requestEpoch).finally(() => {
      if (this.inFlight?.promise === promise) {
        this.inFlight = null;
      }
    });

    this.inFlight = { promise, epoch: requestEpoch, forced: forceRefresh };
    return promise;
  }

  private async getOrImportSigningKey(): Promise<CryptoKey> {
    if (this.cachedSigningKey) {
      return this.cachedSigningKey;
    }
    if (!this.signingKeyPromise) {
      this.signingKeyPromise = importServiceAccountPrivateKey(this.creds.privateKey)
        .then((key) => {
          this.cachedSigningKey = key;
          return key;
        })
        .finally(() => {
          this.signingKeyPromise = null;
        });
    }
    return this.signingKeyPromise;
  }

  private async fetchNewAccessToken(nowSec: number, requestEpoch: number): Promise<string> {
    const signingKey = await this.getOrImportSigningKey();

    const assertion = await createServiceAccountJwtAssertion(this.creds, {
      scope: this.scope,
      nowSec,
      signingKey,
    });

    const timeoutSignal =
      typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(this.requestTimeoutMs)
        : undefined;

    const tokenRes = await this.fetchFn(GOOGLE_OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }).toString(),
      ...(timeoutSignal ? { signal: timeoutSignal } : {}),
    });

    const rawText = await tokenRes.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
    } catch {
      throw new Error(`Invalid Google OAuth2 token response (HTTP ${tokenRes.status}).`);
    }

    if (!tokenRes.ok || typeof parsed.access_token !== 'string' || !parsed.access_token) {
      const msg =
        (typeof parsed.error_description === 'string' && parsed.error_description) ||
        (typeof parsed.error === 'string' && parsed.error) ||
        `Failed to obtain Google OAuth2 access token (HTTP ${tokenRes.status}).`;
      throw new Error(msg);
    }

    const rawExpiresIn =
      typeof parsed.expires_in === 'number' && Number.isFinite(parsed.expires_in)
        ? Math.floor(parsed.expires_in)
        : 3600;
    const expiresIn = Math.max(0, Math.min(rawExpiresIn, MAX_CACHED_TOKEN_TTL_SECONDS));

    const token = parsed.access_token;
    // Only commit to cache if no newer invalidation happened while fetching, and TTL > buffer
    if (requestEpoch === this.cacheEpoch && expiresIn > TOKEN_REFRESH_BUFFER_SECONDS) {
      this.cachedToken = {
        token,
        expiresAtSec: nowSec + expiresIn,
        epoch: requestEpoch,
      };
    }

    return token;
  }
}

interface IsolateTokenEntry {
  privateKey: string;
  provider: GoogleOAuthTokenProvider;
}

const isolateTokenProviders = new Map<string, IsolateTokenEntry>();

/**
 * Returns an isolate-scoped `GoogleOAuthTokenProvider` so warm Cloudflare Worker isolates
 * reuse imported RS256 CryptoKeys and valid OAuth2 tokens across HTTP requests.
 */
export function getSharedGoogleOAuthTokenProvider(
  creds: FirestoreServiceAccountCredentials,
  scope: string = FIRESTORE_OAUTH_SCOPE
): GoogleOAuthTokenProvider {
  const cacheKey = `${creds.projectId}::${creds.databaseId}::${creds.clientEmail}::${scope}`;
  const existing = isolateTokenProviders.get(cacheKey);
  if (existing && existing.privateKey === creds.privateKey) {
    return existing.provider;
  }

  const provider = new GoogleOAuthTokenProvider(creds, { scope });
  isolateTokenProviders.set(cacheKey, {
    privateKey: creds.privateKey,
    provider,
  });
  return provider;
}

export function clearIsolateOAuthTokenCache(): void {
  isolateTokenProviders.clear();
}
