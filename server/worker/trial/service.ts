/**
 * Cloudflare Worker Trial Usage Ledger Service (`POST /api/trial/sync`).
 *
 * Architecture & Compatibility Notes:
 * - Reproduces Android's exact 32-bit FNV-1a `X-Zoya-Client-Auth` token for client
 *   compatibility validation (NOT cryptographic authentication).
 * - Uses HMAC-SHA256(`deviceId`) keyed by `env.TRIAL_DEVICE_HMAC_SECRET` as the
 *   deterministic Firestore document ID in collection `device_trial_ledger`.
 * - Fails closed with HTTP 503 if `TRIAL_DEVICE_HMAC_SECRET` or Firestore is unavailable.
 * - Uses Firestore REST read-write transactions (`runTransaction`) with automatic
 *   `ABORTED` conflict retries to protect concurrent updates to the same device ledger.
 * - Uses zero Worker in-memory state.
 *
 * Duplicate-Request Limitation (Intentional Contract Alignment):
 * The Android client does not send an idempotency key and does not automatically retry
 * `POST /api/trial/sync`. Per product contract, this service intentionally does NOT
 * invent a time-window deduplication heuristic or silently drop legitimate usage deltas.
 * Every valid `POST` atomically applies:
 *   - New record:      used = min(600000, max(deltaMs, reportedUsedMs))
 *   - Existing record: used = min(600000, max(previousUsed, previousUsed + deltaMs, reportedUsedMs))
 * Consequently, if an external caller manually replays an identical request with
 * `deltaMs > 0`, `deltaMs` will be added again (bounded by `TRIAL_LIMIT_MS = 600000`).
 */

import { encodeUtf8, timingSafeStringEqual } from '../auth/crypto';
import type { WorkerFirestoreAdapter } from '../firestore/adapter';
import type { WorkerEnv } from '../types';

export const DEVICE_TRIAL_LEDGER_COLLECTION = 'device_trial_ledger';
export const TRIAL_LIMIT_MS = 600_000;

const DEVICE_ID_MIN_LENGTH = 8;
const DEVICE_ID_MAX_LENGTH = 160;
const DEVICE_ID_PATTERN = /^[a-zA-Z0-9_.:-]+$/;
const FORBIDDEN_DEVICE_IDS = new Set(['unknown', 'null', 'undefined', 'anonymous']);

const FNV1A_OFFSET_BASIS = 0x811c9dc5;
const FNV1A_PRIME = 0x01000193;
const ANDROID_TRIAL_AUTH_PREFIX = 'zoya_trial_auth_v1|';
const ANDROID_TRIAL_AUTH_SUFFIX = '|com.riyajul.zoya';
const ANDROID_CLIENT_TOKEN_PREFIX = 'zoya_client_v1_';

export class TrialSecretConfigurationError extends Error {
  public readonly status = 503;
  public readonly code = 'TRIAL_SECRET_NOT_CONFIGURED';

  constructor(
    message = 'Trial sync storage secret is not configured on the server. Failing closed.'
  ) {
    super(message);
    this.name = 'TrialSecretConfigurationError';
  }
}

export class TrialStorageUnavailableError extends Error {
  public readonly status = 503;
  public readonly code = 'STORAGE_UNAVAILABLE';

  constructor(
    message = 'Durable trial storage (Cloud Firestore) is unavailable.',
    public readonly cause?: unknown
  ) {
    super(message);
    this.name = 'TrialStorageUnavailableError';
  }
}

export interface DeviceTrialLedgerDocument {
  device_id_hash: string;
  used_free_ms: number;
  trial_limit_ms: number;
  limit_reached: boolean;
  first_seen_at_ms: number;
  updated_at_ms: number;
  request_count: number;
}

export interface TrialSyncRequestInput {
  deviceId: string;
  reportedUsedMs: number;
  deltaMs: number;
}

export interface TrialSyncSuccessResult {
  success: true;
  trialVerified: true;
  durableStorage: true;
  deviceIdHash: string;
  usedFreeMs: number;
  remainingFreeMs: number;
  limitReached: boolean;
  serverTimestampMs: number;
}

export interface WorkerTrialServiceDeps {
  firestore: WorkerFirestoreAdapter | null;
  env: Partial<WorkerEnv>;
  nowMsFn?: () => number;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function bytesToLowerHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

/**
 * Validates and trims a client-supplied `deviceId`, preserving original case.
 * Rules:
 * - Trimmed length 8–160 characters
 * - Matches `/^[a-zA-Z0-9_.:-]+$/`
 * - Rejects `unknown`, `null`, `undefined`, `anonymous` (case-insensitive)
 */
export function validateTrialDeviceId(raw: unknown): {
  valid: boolean;
  deviceId?: string;
  error?: string;
} {
  if (typeof raw !== 'string') {
    return {
      valid: false,
      error: 'A valid deviceId string is required.',
    };
  }

  const clean = raw.trim();
  if (clean.length < DEVICE_ID_MIN_LENGTH || clean.length > DEVICE_ID_MAX_LENGTH) {
    return {
      valid: false,
      error: `deviceId must be between ${DEVICE_ID_MIN_LENGTH} and ${DEVICE_ID_MAX_LENGTH} characters.`,
    };
  }

  if (FORBIDDEN_DEVICE_IDS.has(clean.toLowerCase())) {
    return {
      valid: false,
      error: 'deviceId value is not permitted.',
    };
  }

  if (!DEVICE_ID_PATTERN.test(clean)) {
    return {
      valid: false,
      error: 'deviceId contains invalid characters.',
    };
  }

  return {
    valid: true,
    deviceId: clean,
  };
}

/**
 * Parses and clamps a trial millisecond counter (`reportedUsedMs` or `deltaMs`) to `0..600000`.
 * Missing (`undefined` / `null`) values default to `0`.
 */
export function clampTrialDurationMs(raw: unknown): {
  valid: boolean;
  value: number;
} {
  if (raw === undefined || raw === null) {
    return { valid: true, value: 0 };
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return { valid: false, value: 0 };
  }
  const truncated = Math.trunc(raw);
  const clamped = Math.min(TRIAL_LIMIT_MS, Math.max(0, truncated));
  return { valid: true, value: clamped };
}

/**
 * Reproduces the Android client's exact 32-bit FNV-1a token:
 *   clean = deviceId.trim() (case preserved)
 *   raw   = "zoya_trial_auth_v1|" + clean + "|com.riyajul.zoya"
 *   UTF-16 charCodeAt loop with offset 0x811c9dc5 and prime 0x01000193.
 *
 * NOTE: This is compatibility validation with the existing Android client,
 * NOT cryptographic authentication.
 */
export function computeAndroidTrialClientAuthToken(deviceId: string): string {
  const clean = deviceId.trim();
  const raw = `${ANDROID_TRIAL_AUTH_PREFIX}${clean}${ANDROID_TRIAL_AUTH_SUFFIX}`;

  let h = FNV1A_OFFSET_BASIS;
  for (let i = 0; i < raw.length; i++) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, FNV1A_PRIME);
  }

  const unsignedHex = (h >>> 0).toString(16).padStart(8, '0');
  return `${ANDROID_CLIENT_TOKEN_PREFIX}${unsignedHex}`;
}

/**
 * Compares the supplied `X-Zoya-Client-Auth` header exactly against the
 * Android FNV-1a compatibility token for `deviceId`.
 */
export function verifyAndroidTrialClientAuthHeader(
  suppliedHeader: string | null | undefined,
  deviceId: string
): boolean {
  if (typeof suppliedHeader !== 'string' || suppliedHeader.length === 0) {
    return false;
  }
  const expected = computeAndroidTrialClientAuthToken(deviceId);
  return timingSafeStringEqual(suppliedHeader, expected);
}

/**
 * Retrieves `TRIAL_DEVICE_HMAC_SECRET` from Cloudflare Worker env bindings.
 * Fails closed with HTTP 503 if unset, empty, or left as a placeholder.
 * Never logs, prints, or generates a fallback secret.
 */
export function getTrialDeviceHmacSecret(env: Partial<WorkerEnv>): string {
  const raw = typeof env.TRIAL_DEVICE_HMAC_SECRET === 'string'
    ? env.TRIAL_DEVICE_HMAC_SECRET.trim()
    : '';
  if (!raw || raw.startsWith('CHANGE_ME')) {
    throw new TrialSecretConfigurationError();
  }
  return raw;
}

/**
 * Computes the deterministic 64-character lowercase hex HMAC-SHA256 digest of `deviceId`
 * using WebCrypto (`crypto.subtle`) keyed by `TRIAL_DEVICE_HMAC_SECRET`.
 */
export async function computeDeviceIdHmacSha256Hex(
  deviceId: string,
  secret: string
): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(encodeUtf8(secret)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuffer = await crypto.subtle.sign('HMAC', key, toArrayBuffer(encodeUtf8(deviceId)));
  return bytesToLowerHex(new Uint8Array(sigBuffer));
}

function normalizeStoredUsedMs(raw: unknown): number {
  const num = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(num) || num <= 0) {
    return 0;
  }
  return Math.min(TRIAL_LIMIT_MS, Math.trunc(num));
}

function normalizeStoredTimestampMs(raw: unknown, fallbackMs: number): number {
  const num = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(num) || num <= 0) {
    return fallbackMs;
  }
  return Math.trunc(num);
}

function normalizeStoredRequestCount(raw: unknown): number {
  const num = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(num) || num < 0) {
    return 0;
  }
  return Math.trunc(num);
}

/**
 * Atomically reads and updates `device_trial_ledger/{HMAC-SHA256(deviceId)}` inside
 * a Firestore REST read-write transaction.
 */
export async function syncDeviceTrialLedger(
  input: TrialSyncRequestInput,
  deps: WorkerTrialServiceDeps
): Promise<TrialSyncSuccessResult> {
  // Fail closed immediately if secret or durable Firestore storage is unavailable
  const secret = getTrialDeviceHmacSecret(deps.env);
  if (!deps.firestore) {
    throw new TrialStorageUnavailableError();
  }

  const deviceIdHashFull = await computeDeviceIdHmacSha256Hex(input.deviceId, secret);
  const nowMsFn = deps.nowMsFn ?? (() => Date.now());
  const db = deps.firestore;

  try {
    return await db.runTransaction(async (tx) => {
      const snap = await tx.get(DEVICE_TRIAL_LEDGER_COLLECTION, deviceIdHashFull);
      const txNowMs = nowMsFn();

      let usedFreeMs: number;
      let firstSeenAtMs: number;
      let requestCount: number;

      if (!snap.exists || !snap.data) {
        usedFreeMs = Math.min(TRIAL_LIMIT_MS, Math.max(input.deltaMs, input.reportedUsedMs));
        firstSeenAtMs = txNowMs;
        requestCount = 1;
      } else {
        const previousUsed = normalizeStoredUsedMs(snap.data.used_free_ms);
        usedFreeMs = Math.min(
          TRIAL_LIMIT_MS,
          Math.max(previousUsed, previousUsed + input.deltaMs, input.reportedUsedMs)
        );
        firstSeenAtMs = normalizeStoredTimestampMs(snap.data.first_seen_at_ms, txNowMs);
        requestCount = normalizeStoredRequestCount(snap.data.request_count) + 1;
      }

      const limitReached = usedFreeMs >= TRIAL_LIMIT_MS;
      const remainingFreeMs = Math.max(0, TRIAL_LIMIT_MS - usedFreeMs);

      const ledgerDoc: DeviceTrialLedgerDocument = {
        device_id_hash: deviceIdHashFull,
        used_free_ms: usedFreeMs,
        trial_limit_ms: TRIAL_LIMIT_MS,
        limit_reached: limitReached,
        first_seen_at_ms: firstSeenAtMs,
        updated_at_ms: txNowMs,
        request_count: requestCount,
      };

      tx.set(DEVICE_TRIAL_LEDGER_COLLECTION, deviceIdHashFull, ledgerDoc);

      return {
        success: true,
        trialVerified: true,
        durableStorage: true,
        deviceIdHash: deviceIdHashFull.slice(0, 16),
        usedFreeMs,
        remainingFreeMs,
        limitReached,
        serverTimestampMs: txNowMs,
      };
    });
  } catch (err) {
    if (
      err instanceof TrialSecretConfigurationError ||
      err instanceof TrialStorageUnavailableError
    ) {
      throw err;
    }
    throw new TrialStorageUnavailableError(
      'Durable trial storage (Cloud Firestore) is temporarily unavailable.',
      err
    );
  }
}
