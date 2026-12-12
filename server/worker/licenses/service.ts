/**
 * Cloudflare Worker Account & License domain service backed by `WorkerFirestoreAdapter`
 * and pure WebCrypto primitives.
 *
 * Preserves exact Firestore `/licenses/{id}` document schemas, one-phone binding semantics,
 * 24-hour validation write throttle, 24-hour user unbind cooldown, ES256 30-day offline
 * entitlement grace, and AES-256-GCM reversible key reveal parity with `server/licenses.ts`.
 */

import type { WorkerFirestoreAdapter } from '../firestore/adapter';
import type { WorkerEnv } from '../types';
import {
  LicenseEncryptionConfigurationError,
  decryptLicenseKey,
  getLicenseEncryptionSecret,
  hashLicenseKey,
  isValidLicenseKeyFormat,
  maskLicenseKey,
  normalizeLicenseKey,
  randomHexBytes,
} from './crypto';
import {
  EntitlementSigningConfigurationError,
  assertEntitlementSigningConfigured,
  signEs256EntitlementToken,
  verifyEs256EntitlementToken,
} from './entitlementSigning';

export { EntitlementSigningConfigurationError, LicenseEncryptionConfigurationError };

export const USER_UNBIND_COOLDOWN_MS = 24 * 60 * 60 * 1000; // 24 hours
export const VALIDATION_WRITE_THROTTLE_MS = 24 * 60 * 60 * 1000; // 24 hours

export type LicenseStatus = 'unactivated' | 'active' | 'revoked';

export type LicenseAuditAction =
  | 'created'
  | 'activated'
  | 'validated'
  | 'device_rebound'
  | 'device_unbound'
  | 'revoked';

export interface LicenseAuditEntry {
  id: string;
  action: LicenseAuditAction;
  timestamp: string;
  actor: string;
  details: string;
}

export interface LinkedDeviceInfo {
  deviceId: string;
  deviceModel: string;
  androidVersion?: string | null;
  appVersion?: string | null;
  linkedAt: string;
}

export interface LicenseRecord {
  id: string;
  keyHash: string;
  maskedKey: string;
  keyLastFour: string;
  encryptedKey?: string | null;
  customerName: string;
  customerEmail: string;
  userSub?: string | null;
  licenseType: 'Lifetime';
  status: LicenseStatus;
  createdBy: { email: string; name: string };
  createdAt: string;
  updatedAt: string;
  activatedAt: string | null;
  revokedAt: string | null;
  revokedBy: { email: string; name: string } | null;
  revokeReason: string | null;
  linkedDevice: LinkedDeviceInfo | null;
  lastSeenAt: string | null;
  validationCount: number;
  bindingVersion: number;
  lastUnboundAt: string | null;
  lastUserUnboundAt?: string | null;
  unbindCount: number;
  lastUnboundDeviceId?: string | null;
  deviceFcmToken?: string | null;
  deviceFcmTokenUpdatedAt?: string | null;
  auditLog: LicenseAuditEntry[];
}

export class WorkerLicenseStorageError extends Error {
  public readonly status = 503;
  public readonly code = 'STORAGE_UNAVAILABLE';

  constructor(message: string, public readonly cause?: unknown) {
    super(message);
    this.name = 'WorkerLicenseStorageError';
  }
}

export interface AndroidValidationRequest {
  licenseKey?: unknown;
  entitlementToken?: unknown;
  deviceInfo?: {
    deviceId?: unknown;
    deviceModel?: unknown;
    androidVersion?: unknown;
    appVersion?: unknown;
  } | null;
}

export interface AndroidValidationResponse {
  valid: boolean;
  status:
    | 'active'
    | 'unactivated'
    | 'revoked'
    | 'device_mismatch'
    | 'not_found'
    | 'malformed'
    | 'storage_error';
  code:
    | 'LICENSE_VALID'
    | 'LICENSE_NOT_ACTIVATED'
    | 'MALFORMED_KEY'
    | 'UNKNOWN_KEY'
    | 'INVALID_DEVICE_INFO'
    | 'DEVICE_MISMATCH'
    | 'LICENSE_REVOKED'
    | 'STORAGE_UNAVAILABLE';
  httpStatus: number;
  error?: string;
  revokedAt?: string | null;
  entitlementToken?: string;
  isOfflineGrace?: boolean;
  license?: {
    id: string;
    maskedKey: string;
    licenseType: 'Lifetime';
    status: 'active';
    customerName: string;
    activatedAt: string;
    lastSeenAt: string;
    bindingVersion: number;
    linkedDevice: LinkedDeviceInfo | null;
  };
}

export interface UserAccountLicenseView {
  id: string;
  maskedKey: string;
  licenseType: 'Lifetime';
  status: LicenseStatus;
  createdAt: string;
  activatedAt: string | null;
  lastSeenAt: string | null;
  revokedAt: string | null;
  canRevealKey: boolean;
  canUnbindDevice: boolean;
  lastUnboundAt: string | null;
  lastUserUnboundAt: string | null;
  nextUnbindAvailableAt: string | null;
  matchMethod: 'user_sub' | 'verified_email';
  linkedDevice: {
    deviceModel: string;
    androidVersion: string | null;
    appVersion: string | null;
    linkedAt: string;
  } | null;
}

export interface UserAccountLicenseSummary {
  status: 'active' | 'unactivated' | 'revoked' | 'not_purchased';
  hasLicense: boolean;
  license: UserAccountLicenseView | null;
  licenseCount: number;
  linkageMode: 'user_sub_or_verified_email';
}

export interface RevealLicenseKeyResult {
  success: boolean;
  status: number;
  licenseKey?: string;
  error?: string;
  code?:
    | 'KEY_NOT_RECOVERABLE'
    | 'DECRYPTION_FAILED'
    | 'LICENSE_NOT_FOUND'
    | 'UNAUTHORIZED'
    | 'CONFIGURATION_ERROR'
    | 'STORAGE_UNAVAILABLE';
}

export interface PostCommitDeviceUnbindFcmContext {
  fcmToken: string | null;
  deviceId: string;
  eventId: string;
  eventType: 'license_unbound';
  licenseId: string;
  maskedKey: string;
  bindingVersion: number;
  initiatedBy: 'user';
  timestamp: string;
}

export type PostCommitDeviceUnbindHook = (
  payload: PostCommitDeviceUnbindFcmContext
) => Promise<void>;

export interface UserUnbindDeviceResult {
  success: boolean;
  status: number;
  message?: string;
  licenseSummary?: UserAccountLicenseSummary;
  error?: string;
  code?:
    | 'LICENSE_NOT_FOUND'
    | 'UNAUTHORIZED'
    | 'LICENSE_REVOKED'
    | 'LICENSE_NOT_BOUND'
    | 'UNBIND_COOLDOWN_ACTIVE'
    | 'STORAGE_UNAVAILABLE';
  nextUnbindAvailableAt?: string | null;
}

export interface UserLogoutLicenseResult {
  success: boolean;
  status: number;
  loggedOut?: boolean;
  deviceBindingPreserved?: boolean;
  message?: string;
  error?: string;
  code?: 'LICENSE_NOT_FOUND' | 'UNAUTHORIZED' | 'STORAGE_UNAVAILABLE';
}

export interface WorkerLicenseServiceDeps {
  firestore: WorkerFirestoreAdapter | null;
  env: Partial<WorkerEnv>;
  nowMsFn?: () => number;
  onPostCommitDeviceUnbindFcm?: PostCommitDeviceUnbindHook;
}

// Isolate-level async mutex serializing intra-isolate concurrent license mutations
let licenseOperationChain: Promise<unknown> = Promise.resolve();
export function withWorkerLicenseLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = licenseOperationChain.then(fn, fn);
  licenseOperationChain = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

export function sanitizeText(raw: unknown, maxLen = 200): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\x00-\x1F\x7F]/g, ' ')
    .trim()
    .slice(0, maxLen);
}

export function isValidDeviceId(id: unknown): boolean {
  if (typeof id !== 'string') return false;
  if (id !== id.trim()) return false;
  const trimmed = id.trim();
  if (trimmed.length < 8 || trimmed.length > 120) return false;
  const lower = trimmed.toLowerCase();
  if (
    lower === 'unknown' ||
    lower === 'null' ||
    lower === 'undefined' ||
    lower === 'none' ||
    lower === '12345678' ||
    /^0+$/.test(lower)
  ) {
    return false;
  }
  return /^[a-zA-Z0-9_\-.:]+$/.test(trimmed);
}

export function validateClientDeviceInfo(deviceInfo: unknown): {
  valid: boolean;
  error?: string;
  data?: {
    deviceId: string;
    deviceModel: string;
    androidVersion: string | null;
    appVersion: string | null;
  };
} {
  if (!deviceInfo || typeof deviceInfo !== 'object') {
    return {
      valid: false,
      error: 'Device information is required to activate or validate a lifetime license on this phone.',
    };
  }

  const raw = deviceInfo as Record<string, unknown>;
  const deviceId = typeof raw.deviceId === 'string' ? raw.deviceId.trim() : '';
  const deviceModel =
    typeof raw.deviceModel === 'string' ? raw.deviceModel.trim().slice(0, 120) : '';

  if (!isValidDeviceId(deviceId)) {
    return {
      valid: false,
      error:
        'A valid Android device identifier (minimum 8 alphanumeric characters) is required for device binding.',
    };
  }

  const cleanModel = deviceModel.length >= 2 ? deviceModel : 'Android Device';
  const androidVersion =
    typeof raw.androidVersion === 'string' ? raw.androidVersion.trim().slice(0, 60) : null;
  const appVersion =
    typeof raw.appVersion === 'string' ? raw.appVersion.trim().slice(0, 60) : null;

  return {
    valid: true,
    data: {
      deviceId,
      deviceModel: cleanModel,
      androidVersion,
      appVersion,
    },
  };
}

export function isValidFcmRegistrationToken(token: unknown): boolean {
  if (typeof token !== 'string') return false;
  const trimmed = token.trim();
  if (trimmed !== token) return false;
  if (trimmed.length < 20 || trimmed.length > 4096) return false;
  if (/[\s\x00-\x1F\x7F]/.test(trimmed)) return false;
  return true;
}

export function sanitizeLicenseForResponse(record: LicenseRecord): LicenseRecord {
  const copy = { ...(record as unknown as Record<string, unknown>) };
  delete copy.deviceFcmToken;
  delete copy.deviceFcmTokenUpdatedAt;
  delete copy.licenseKey;
  delete copy.plaintextKey;
  delete copy.rawKey;
  return copy as unknown as LicenseRecord;
}

export function sanitizeRecordForStorage(record: LicenseRecord): LicenseRecord {
  const copy = { ...(record as unknown as Record<string, unknown>) };
  delete copy.licenseKey;
  delete copy.plaintextKey;
  delete copy.rawKey;
  delete copy.paymentReference;
  delete copy.paymentVerified;
  delete copy.amount;
  delete copy.currency;
  delete copy.verifiedBy;
  delete copy.verifiedAt;
  delete copy.isComplimentary;
  delete copy.complimentaryReason;

  return Object.fromEntries(
    Object.entries(copy).filter(([, v]) => v !== undefined)
  ) as unknown as LicenseRecord;
}

function extractAuthoritativeLastUserUnboundAt(raw: Record<string, any>): string | null {
  if (typeof raw.lastUserUnboundAt === 'string' && raw.lastUserUnboundAt.trim()) {
    const trimmed = raw.lastUserUnboundAt.trim();
    if (Number.isFinite(Date.parse(trimmed))) {
      return trimmed;
    }
  }

  if (Array.isArray(raw.auditLog)) {
    let latestMs = -Infinity;
    let latestIso: string | null = null;
    for (const entry of raw.auditLog) {
      if (
        entry &&
        typeof entry === 'object' &&
        entry.action === 'device_unbound' &&
        typeof entry.timestamp === 'string' &&
        entry.timestamp.trim()
      ) {
        const trimmed = entry.timestamp.trim();
        const parsed = Date.parse(trimmed);
        if (Number.isFinite(parsed) && parsed > latestMs) {
          latestMs = parsed;
          latestIso = trimmed;
        }
      }
    }
    return latestIso;
  }

  return null;
}

function normalizeSafeInt(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isInteger(value)) {
    return value;
  }
  if (typeof value === 'bigint') {
    return Number(value);
  }
  const n = Number(value);
  return Number.isInteger(n) ? n : fallback;
}

export function normalizeLicenseRecordOnRead(
  raw: Record<string, any>,
  nowMs = Date.now()
): LicenseRecord {
  const fallbackIso = new Date(nowMs).toISOString();
  const statusRaw = String(raw.status || '').trim();
  let status: LicenseStatus = 'unactivated';
  if (statusRaw === 'active') {
    status = 'active';
  } else if (statusRaw === 'revoked') {
    status = 'revoked';
  } else {
    status = 'unactivated';
  }

  let linkedDevice: LinkedDeviceInfo | null = null;
  if (raw.linkedDevice && typeof raw.linkedDevice === 'object' && raw.linkedDevice.deviceId) {
    linkedDevice = {
      deviceId: String(raw.linkedDevice.deviceId).trim(),
      deviceModel: String(raw.linkedDevice.deviceModel || 'Android Device').trim(),
      androidVersion: raw.linkedDevice.androidVersion
        ? String(raw.linkedDevice.androidVersion).trim()
        : null,
      appVersion: raw.linkedDevice.appVersion ? String(raw.linkedDevice.appVersion).trim() : null,
      linkedAt: String(
        raw.linkedDevice.linkedAt || raw.activatedAt || raw.createdAt || fallbackIso
      ),
    };
  }

  const parsedUnbindCount = Math.max(0, normalizeSafeInt(raw.unbindCount, 0));
  const parsedBindingVersion = normalizeSafeInt(raw.bindingVersion, 0);
  const safeBindingVersion =
    parsedBindingVersion >= 1 ? parsedBindingVersion : Math.max(1, parsedUnbindCount + 1);
  const parsedValidationCount = normalizeSafeInt(raw.validationCount, 0);

  const record: LicenseRecord = {
    id: String(raw.id || ''),
    keyHash: String(raw.keyHash || ''),
    maskedKey: String(raw.maskedKey || ''),
    keyLastFour: String(raw.keyLastFour || String(raw.maskedKey || '').slice(-4) || ''),
    encryptedKey:
      raw.encryptedKey && typeof raw.encryptedKey === 'string' ? raw.encryptedKey.trim() : null,
    customerName: String(raw.customerName || ''),
    customerEmail: String(raw.customerEmail || ''),
    userSub: raw.userSub && typeof raw.userSub === 'string' ? raw.userSub.trim() : null,
    licenseType: 'Lifetime',
    status,
    createdBy:
      raw.createdBy && typeof raw.createdBy === 'object'
        ? { email: String(raw.createdBy.email || ''), name: String(raw.createdBy.name || '') }
        : { email: 'admin@zoya.ai', name: 'Administrator' },
    createdAt: String(raw.createdAt || fallbackIso),
    updatedAt: String(raw.updatedAt || fallbackIso),
    activatedAt: raw.activatedAt ? String(raw.activatedAt) : null,
    revokedAt: raw.revokedAt ? String(raw.revokedAt) : null,
    revokedBy:
      raw.revokedBy && typeof raw.revokedBy === 'object'
        ? { email: String(raw.revokedBy.email || ''), name: String(raw.revokedBy.name || '') }
        : null,
    revokeReason: raw.revokeReason ? String(raw.revokeReason) : null,
    linkedDevice,
    lastSeenAt: raw.lastSeenAt ? String(raw.lastSeenAt) : null,
    validationCount: parsedValidationCount || (status === 'active' ? 1 : 0),
    bindingVersion: safeBindingVersion,
    lastUnboundAt: raw.lastUnboundAt ? String(raw.lastUnboundAt) : null,
    lastUserUnboundAt: extractAuthoritativeLastUserUnboundAt(raw),
    unbindCount: parsedUnbindCount,
    lastUnboundDeviceId:
      raw.lastUnboundDeviceId && typeof raw.lastUnboundDeviceId === 'string'
        ? raw.lastUnboundDeviceId.trim()
        : null,
    deviceFcmToken:
      raw.deviceFcmToken && typeof raw.deviceFcmToken === 'string'
        ? raw.deviceFcmToken.trim()
        : null,
    deviceFcmTokenUpdatedAt:
      raw.deviceFcmTokenUpdatedAt && typeof raw.deviceFcmTokenUpdatedAt === 'string'
        ? raw.deviceFcmTokenUpdatedAt.trim()
        : null,
    auditLog: Array.isArray(raw.auditLog) ? raw.auditLog : [],
  };

  return sanitizeRecordForStorage(record);
}

export function getUserUnbindCooldownStatus(
  record: Pick<LicenseRecord, 'lastUserUnboundAt'>,
  nowMs = Date.now()
): {
  active: boolean;
  nextUnbindAvailableAt: string | null;
  remainingMs: number;
} {
  if (!record.lastUserUnboundAt) {
    return { active: false, nextUnbindAvailableAt: null, remainingMs: 0 };
  }
  const parsedMs = Date.parse(record.lastUserUnboundAt);
  if (!Number.isFinite(parsedMs)) {
    return { active: false, nextUnbindAvailableAt: null, remainingMs: 0 };
  }
  const nextAvailableMs = parsedMs + USER_UNBIND_COOLDOWN_MS;
  if (nowMs < nextAvailableMs) {
    return {
      active: true,
      nextUnbindAvailableAt: new Date(nextAvailableMs).toISOString(),
      remainingMs: nextAvailableMs - nowMs,
    };
  }
  return { active: false, nextUnbindAvailableAt: null, remainingMs: 0 };
}

function buildSafeAndroidLicenseView(
  record: LicenseRecord,
  nowIso: string
): NonNullable<AndroidValidationResponse['license']> {
  return {
    id: record.id,
    maskedKey: record.maskedKey,
    licenseType: 'Lifetime',
    status: 'active',
    customerName: record.customerName,
    activatedAt: record.activatedAt || record.updatedAt || nowIso,
    lastSeenAt: record.lastSeenAt || record.activatedAt || nowIso,
    bindingVersion:
      typeof record.bindingVersion === 'number' &&
      Number.isInteger(record.bindingVersion) &&
      record.bindingVersion >= 1
        ? record.bindingVersion
        : 1,
    linkedDevice: record.linkedDevice,
  };
}

export function buildUnboundLicenseMutation(params: {
  current: LicenseRecord;
  nowMs: number;
  initiatedBy: 'admin' | 'user';
  actorLabel: string;
  auditAction: 'device_rebound' | 'device_unbound';
  buildAuditDetails: (ctx: { prevDeviceLabel: string; nextBindingVersion: number }) => string;
  userSubToPersist?: string | null;
}): {
  updated: LicenseRecord;
  prevDeviceModel: string;
  capturedDeviceId: string;
  capturedFcmToken: string | null;
  capturedBindingVersion: number;
  eventId: string;
} {
  const {
    current,
    nowMs,
    initiatedBy,
    actorLabel,
    auditAction,
    buildAuditDetails,
    userSubToPersist,
  } = params;
  const nowIso = new Date(nowMs).toISOString();
  const prevDevice = current.linkedDevice!;
  const capturedDeviceId = prevDevice.deviceId;
  const capturedFcmToken = current.deviceFcmToken || null;
  const capturedBindingVersion = current.bindingVersion >= 1 ? current.bindingVersion : 1;
  const eventId = `evt_${crypto.randomUUID()}`;
  const prevDeviceLabel = `${prevDevice.deviceModel} (${prevDevice.deviceId})`;
  const nextBindingVersion = capturedBindingVersion + 1;
  const nextUnbindCount = (current.unbindCount || 0) + 1;

  const auditEntry: LicenseAuditEntry = {
    id: `aud_${nowMs}_${randomHexBytes(3)}`,
    action: auditAction,
    timestamp: nowIso,
    actor: actorLabel,
    details: buildAuditDetails({ prevDeviceLabel, nextBindingVersion }),
  };

  const updated: LicenseRecord = sanitizeRecordForStorage({
    ...current,
    ...(userSubToPersist !== undefined ? { userSub: userSubToPersist } : {}),
    licenseType: 'Lifetime',
    status: 'unactivated',
    activatedAt: current.activatedAt,
    linkedDevice: null,
    bindingVersion: nextBindingVersion,
    lastUnboundAt: nowIso,
    ...(initiatedBy === 'user' ? { lastUserUnboundAt: nowIso } : {}),
    unbindCount: nextUnbindCount,
    lastUnboundDeviceId: prevDevice.deviceId,
    deviceFcmToken: null,
    deviceFcmTokenUpdatedAt: null,
    updatedAt: nowIso,
    auditLog: [...(current.auditLog || []), auditEntry],
  });

  return {
    updated,
    prevDeviceModel: prevDevice.deviceModel,
    capturedDeviceId,
    capturedFcmToken,
    capturedBindingVersion,
    eventId,
  };
}

export function assertFirestoreReady(firestore: WorkerFirestoreAdapter | null): WorkerFirestoreAdapter {
  if (!firestore) {
    throw new WorkerLicenseStorageError(
      'Persistent license storage (Cloud Firestore) is unavailable.'
    );
  }
  return firestore;
}

export async function getLicenseByKeyHashFresh(
  firestore: WorkerFirestoreAdapter | null,
  keyHash: string,
  nowMs: number
): Promise<LicenseRecord | null> {
  const db = assertFirestoreReady(firestore);
  try {
    const docs = await db.queryDocumentsEq('licenses', 'keyHash', keyHash, 1);
    if (docs.length > 0 && docs[0].data) {
      return normalizeLicenseRecordOnRead(docs[0].data, nowMs);
    }
    return null;
  } catch (err) {
    if (err instanceof WorkerLicenseStorageError) {
      throw err;
    }
    throw new WorkerLicenseStorageError(
      'Persistent license storage (Cloud Firestore) is unavailable. Could not query license record by keyHash.',
      err
    );
  }
}

export async function getLicenseByIdFresh(
  firestore: WorkerFirestoreAdapter | null,
  licenseId: string,
  nowMs: number
): Promise<LicenseRecord | null> {
  const cleanId = sanitizeText(licenseId, 100);
  if (!cleanId) return null;

  const db = assertFirestoreReady(firestore);
  try {
    const snap = await db.getDocumentById('licenses', cleanId);
    if (snap.exists && snap.data) {
      return normalizeLicenseRecordOnRead(snap.data, nowMs);
    }
    return null;
  } catch (err) {
    if (err instanceof WorkerLicenseStorageError) {
      throw err;
    }
    throw new WorkerLicenseStorageError(
      'Persistent license storage (Cloud Firestore) is unavailable. Could not read license record.',
      err
    );
  }
}

function isLicenseOwnedByAuthenticatedUser(
  record: LicenseRecord,
  user: { googleSub: string; email: string; emailVerified: boolean }
): 'user_sub' | 'verified_email' | null {
  const normalizedUserEmail = (user.email || '').trim().toLowerCase();
  const normalizedLicenseEmail = (record.customerEmail || '').trim().toLowerCase();
  const hasVerifiedEmailMatch =
    Boolean(user.emailVerified) &&
    Boolean(normalizedUserEmail) &&
    Boolean(normalizedLicenseEmail) &&
    normalizedLicenseEmail === normalizedUserEmail;

  if (record.userSub && user.googleSub) {
    if (record.userSub !== user.googleSub) {
      return null;
    }
    if (normalizedLicenseEmail && (!user.emailVerified || normalizedLicenseEmail !== normalizedUserEmail)) {
      return null;
    }
    return 'user_sub';
  }

  if (hasVerifiedEmailMatch) {
    return 'verified_email';
  }
  return null;
}

function selectPrimaryUserLicense(
  matches: Array<{ record: LicenseRecord; matchMethod: 'user_sub' | 'verified_email' }>
): { record: LicenseRecord; matchMethod: 'user_sub' | 'verified_email' } | null {
  if (matches.length === 0) return null;
  const priority: Record<LicenseStatus, number> = {
    active: 3,
    unactivated: 2,
    revoked: 1,
  };
  const sorted = [...matches].sort((a, b) => {
    const pDiff = priority[b.record.status] - priority[a.record.status];
    if (pDiff !== 0) return pDiff;
    return Date.parse(b.record.createdAt || '') - Date.parse(a.record.createdAt || '');
  });
  return sorted[0];
}

async function findUserOwnedLicenses(
  firestore: WorkerFirestoreAdapter | null,
  user: { googleSub: string; email: string; emailVerified: boolean },
  nowMs: number
): Promise<Array<{ record: LicenseRecord; matchMethod: 'user_sub' | 'verified_email' }>> {
  const db = assertFirestoreReady(firestore);
  const normalizedEmail = (user.email || '').trim().toLowerCase();
  const matchedMap = new Map<
    string,
    { record: LicenseRecord; matchMethod: 'user_sub' | 'verified_email' }
  >();

  try {
    if (user.googleSub) {
      const subDocs = await db.queryDocumentsEq('licenses', 'userSub', user.googleSub, 10);
      for (const docSnap of subDocs) {
        if (docSnap.data && docSnap.data.id && docSnap.data.keyHash) {
          const normalized = normalizeLicenseRecordOnRead(docSnap.data, nowMs);
          const matchMethod = isLicenseOwnedByAuthenticatedUser(normalized, user);
          if (matchMethod) {
            matchedMap.set(normalized.id, { record: normalized, matchMethod });
          }
        }
      }
    }

    if (user.emailVerified && normalizedEmail) {
      const emailDocs = await db.queryDocumentsEq(
        'licenses',
        'customerEmail',
        normalizedEmail,
        10
      );
      for (const docSnap of emailDocs) {
        if (docSnap.data && docSnap.data.id && docSnap.data.keyHash) {
          const normalized = normalizeLicenseRecordOnRead(docSnap.data, nowMs);
          const matchMethod = isLicenseOwnedByAuthenticatedUser(normalized, user);
          if (matchMethod && !matchedMap.has(normalized.id)) {
            matchedMap.set(normalized.id, { record: normalized, matchMethod });
          }
        }
      }
    }
  } catch (err) {
    if (err instanceof WorkerLicenseStorageError) {
      throw err;
    }
    throw new WorkerLicenseStorageError(
      'Persistent license storage (Cloud Firestore) is unavailable. Could not verify license status.',
      err
    );
  }

  return Array.from(matchedMap.values());
}

async function buildOfflineGraceResponse(params: {
  rawToken: string;
  keyHash: string;
  normalizedKey: string;
  clientDevice: { deviceId: string; deviceModel: string };
  env: Partial<WorkerEnv>;
  nowMs: number;
  storageErrorMessage: string;
}): Promise<AndroidValidationResponse> {
  const nowIso = new Date(params.nowMs).toISOString();
  const tokenVerification = await verifyEs256EntitlementToken(params.rawToken, params.env, {
    expectedKeyHash: params.keyHash,
    expectedDeviceId: params.clientDevice.deviceId,
    nowSec: Math.floor(params.nowMs / 1000),
  });

  if (tokenVerification.valid && tokenVerification.payload) {
    return {
      valid: true,
      status: 'active',
      code: 'LICENSE_VALID',
      httpStatus: 200,
      isOfflineGrace: true,
      entitlementToken: params.rawToken,
      error:
        'Server storage is temporarily unavailable. License validated via cryptographic offline grace token on bound device.',
      license: {
        id: tokenVerification.payload.licenseId,
        maskedKey:
          tokenVerification.payload.maskedKey || maskLicenseKey(params.normalizedKey).maskedKey,
        licenseType: 'Lifetime',
        status: 'active',
        customerName: 'Lifetime Subscriber',
        activatedAt: tokenVerification.payload.act || nowIso,
        lastSeenAt: nowIso,
        bindingVersion: tokenVerification.payload.bindingVersion,
        linkedDevice: {
          deviceId: params.clientDevice.deviceId,
          deviceModel: params.clientDevice.deviceModel,
          linkedAt: tokenVerification.payload.act || nowIso,
        },
      },
    };
  }

  if (tokenVerification.reason?.includes('different Android device')) {
    return {
      valid: false,
      status: 'device_mismatch',
      code: 'DEVICE_MISMATCH',
      httpStatus: 403,
      error: 'Offline grace token was issued to a different Android device.',
    };
  }

  return {
    valid: false,
    status: 'storage_error',
    code: 'STORAGE_UNAVAILABLE',
    httpStatus: 503,
    error: params.storageErrorMessage,
  };
}

export async function activateLicenseForAndroid(
  payload: AndroidValidationRequest,
  deps: WorkerLicenseServiceDeps
): Promise<AndroidValidationResponse> {
  if (!payload || typeof payload !== 'object') {
    return {
      valid: false,
      status: 'malformed',
      code: 'MALFORMED_KEY',
      httpStatus: 400,
      error: 'Request payload is required.',
    };
  }

  const normalizedKey = normalizeLicenseKey(payload.licenseKey);
  if (!normalizedKey || !isValidLicenseKeyFormat(normalizedKey)) {
    return {
      valid: false,
      status: 'malformed',
      code: 'MALFORMED_KEY',
      httpStatus: 400,
      error: 'License key format is invalid. Expected ZOYA-XXXX-XXXX-XXXX.',
    };
  }

  const deviceValidation = validateClientDeviceInfo(payload.deviceInfo);
  if (!deviceValidation.valid || !deviceValidation.data) {
    return {
      valid: false,
      status: 'malformed',
      code: 'INVALID_DEVICE_INFO',
      httpStatus: 400,
      error: deviceValidation.error || 'A valid Android device identifier is required.',
    };
  }

  const keyHash = await hashLicenseKey(normalizedKey);
  const rawToken = typeof payload.entitlementToken === 'string' ? payload.entitlementToken.trim() : '';
  const clientDevice = deviceValidation.data;
  const nowMsFn = deps.nowMsFn ?? (() => Date.now());

  return withWorkerLicenseLock(async () => {
    const nowMs = nowMsFn();
    const nowIso = new Date(nowMs).toISOString();
    const nowSec = Math.floor(nowMs / 1000);

    try {
      const existing = await getLicenseByKeyHashFresh(deps.firestore, keyHash, nowMs);
      if (!existing) {
        return {
          valid: false,
          status: 'not_found',
          code: 'UNKNOWN_KEY',
          httpStatus: 404,
          error: 'License key not found.',
        };
      }

      if (existing.status === 'revoked') {
        return {
          valid: false,
          status: 'revoked',
          code: 'LICENSE_REVOKED',
          httpStatus: 403,
          revokedAt: existing.revokedAt,
          error: 'This lifetime license has been revoked and is no longer valid.',
        };
      }

      if (existing.status === 'active' && existing.linkedDevice && existing.linkedDevice.deviceId) {
        if (existing.linkedDevice.deviceId !== clientDevice.deviceId) {
          return {
            valid: false,
            status: 'device_mismatch',
            code: 'DEVICE_MISMATCH',
            httpStatus: 403,
            error: `This lifetime license is already bound to another phone (${existing.linkedDevice.deviceModel}). One-phone lifetime license policy is strictly enforced.`,
          };
        }

        // Same device & already active: issue entitlement token with zero Firestore writes
        const entitlementToken = await signEs256EntitlementToken(
          {
            licenseId: existing.id,
            keyHash: existing.keyHash,
            maskedKey: existing.maskedKey,
            activatedAt: existing.activatedAt || existing.updatedAt || nowIso,
            deviceId: existing.linkedDevice.deviceId,
            bindingVersion: existing.bindingVersion,
            status: 'active',
          },
          deps.env,
          nowSec
        );

        return {
          valid: true,
          status: 'active',
          code: 'LICENSE_VALID',
          httpStatus: 200,
          entitlementToken,
          license: buildSafeAndroidLicenseView(existing, nowIso),
        };
      }

      if (
        !existing.linkedDevice &&
        existing.lastUnboundDeviceId &&
        existing.lastUnboundDeviceId === clientDevice.deviceId
      ) {
        return {
          valid: false,
          status: 'device_mismatch',
          code: 'DEVICE_MISMATCH',
          httpStatus: 403,
          error:
            'This device was unbound from the license and cannot automatically reclaim it. Activate the license on your new Android device first.',
        };
      }

      // Fail closed BEFORE mutating Firestore if ES256 signing is not configured
      await assertEntitlementSigningConfigured(deps.env);

      const db = assertFirestoreReady(deps.firestore);
      const txResult = await db.runTransaction(async (tx) => {
        const snap = await tx.get('licenses', existing.id);
        if (!snap.exists || !snap.data) {
          throw new Error('License document missing during transaction.');
        }

        const txNowMs = nowMsFn();
        const txNowIso = new Date(txNowMs).toISOString();
        const current = normalizeLicenseRecordOnRead(snap.data, txNowMs);

        if (current.status === 'revoked') {
          return { type: 'revoked' as const, revokedAt: current.revokedAt };
        }

        if (current.linkedDevice && current.linkedDevice.deviceId) {
          if (current.linkedDevice.deviceId !== clientDevice.deviceId) {
            return {
              type: 'mismatch' as const,
              boundModel: current.linkedDevice.deviceModel,
            };
          }
          if (current.status === 'active') {
            return { type: 'already_active' as const, record: current };
          }
        }

        if (current.lastUnboundDeviceId && current.lastUnboundDeviceId === clientDevice.deviceId) {
          return { type: 'previous_device_unbound' as const };
        }

        const newLinkedDevice: LinkedDeviceInfo = {
          deviceId: clientDevice.deviceId,
          deviceModel: clientDevice.deviceModel,
          androidVersion: clientDevice.androidVersion,
          appVersion: clientDevice.appVersion,
          linkedAt: txNowIso,
        };

        const updatedAudit = [...(current.auditLog || [])];
        updatedAudit.push({
          id: `aud_${txNowMs}_${randomHexBytes(3)}`,
          action: 'activated',
          timestamp: txNowIso,
          actor: 'Zoya Android Phone',
          details: `Lifetime license activated and permanently bound to ${clientDevice.deviceModel} (${clientDevice.deviceId}).`,
        });

        const updated: LicenseRecord = sanitizeRecordForStorage({
          ...current,
          status: 'active',
          bindingVersion: current.bindingVersion >= 1 ? current.bindingVersion : 1,
          activatedAt: current.activatedAt || txNowIso,
          lastSeenAt: txNowIso,
          validationCount: 1,
          linkedDevice: newLinkedDevice,
          lastUnboundAt: current.lastUnboundAt ?? null,
          lastUserUnboundAt: current.lastUserUnboundAt ?? null,
          lastUnboundDeviceId: null,
          deviceFcmToken: null,
          deviceFcmTokenUpdatedAt: null,
          updatedAt: txNowIso,
          auditLog: updatedAudit,
        });

        tx.set('licenses', current.id, updated);
        return { type: 'activated' as const, record: updated };
      });

      if (txResult.type === 'revoked') {
        return {
          valid: false,
          status: 'revoked',
          code: 'LICENSE_REVOKED',
          httpStatus: 403,
          revokedAt: txResult.revokedAt,
          error: 'This lifetime license has been revoked.',
        };
      }

      if (txResult.type === 'previous_device_unbound') {
        return {
          valid: false,
          status: 'device_mismatch',
          code: 'DEVICE_MISMATCH',
          httpStatus: 403,
          error:
            'This device was unbound from the license and cannot automatically reclaim it. Activate the license on your new Android device first.',
        };
      }

      if (txResult.type === 'mismatch') {
        return {
          valid: false,
          status: 'device_mismatch',
          code: 'DEVICE_MISMATCH',
          httpStatus: 403,
          error: `This lifetime license is already bound to another phone (${txResult.boundModel}). One-phone lifetime license policy is strictly enforced.`,
        };
      }

      const saved = txResult.record;
      const entitlementToken = await signEs256EntitlementToken(
        {
          licenseId: saved.id,
          keyHash: saved.keyHash,
          maskedKey: saved.maskedKey,
          activatedAt: saved.activatedAt || nowIso,
          deviceId: saved.linkedDevice?.deviceId || clientDevice.deviceId,
          bindingVersion: saved.bindingVersion,
          status: 'active',
        },
        deps.env,
        nowSec
      );

      return {
        valid: true,
        status: 'active',
        code: 'LICENSE_VALID',
        httpStatus: 200,
        entitlementToken,
        license: buildSafeAndroidLicenseView(saved, nowIso),
      };
    } catch (err) {
      if (err instanceof EntitlementSigningConfigurationError) {
        throw err;
      }
      if (err instanceof WorkerLicenseStorageError) {
        return buildOfflineGraceResponse({
          rawToken,
          keyHash,
          normalizedKey,
          clientDevice,
          env: deps.env,
          nowMs,
          storageErrorMessage: err.message,
        });
      }
      const wrapped = new WorkerLicenseStorageError(
        'Persistent license storage (Cloud Firestore) is unavailable.',
        err
      );
      return buildOfflineGraceResponse({
        rawToken,
        keyHash,
        normalizedKey,
        clientDevice,
        env: deps.env,
        nowMs,
        storageErrorMessage: wrapped.message,
      });
    }
  });
}

export async function verifyLicenseForAndroid(
  payload: AndroidValidationRequest,
  deps: WorkerLicenseServiceDeps
): Promise<AndroidValidationResponse> {
  if (!payload || typeof payload !== 'object') {
    return {
      valid: false,
      status: 'malformed',
      code: 'MALFORMED_KEY',
      httpStatus: 400,
      error: 'Request payload is required.',
    };
  }

  const normalizedKey = normalizeLicenseKey(payload.licenseKey);
  if (!normalizedKey || !isValidLicenseKeyFormat(normalizedKey)) {
    return {
      valid: false,
      status: 'malformed',
      code: 'MALFORMED_KEY',
      httpStatus: 400,
      error: 'License key format is invalid. Expected ZOYA-XXXX-XXXX-XXXX.',
    };
  }

  const deviceValidation = validateClientDeviceInfo(payload.deviceInfo);
  if (!deviceValidation.valid || !deviceValidation.data) {
    return {
      valid: false,
      status: 'malformed',
      code: 'INVALID_DEVICE_INFO',
      httpStatus: 400,
      error: deviceValidation.error || 'A valid Android device identifier is required.',
    };
  }

  const keyHash = await hashLicenseKey(normalizedKey);
  const clientDevice = deviceValidation.data;
  const nowMs = (deps.nowMsFn ?? (() => Date.now()))();
  const nowIso = new Date(nowMs).toISOString();

  try {
    const existing = await getLicenseByKeyHashFresh(deps.firestore, keyHash, nowMs);
    if (!existing) {
      return {
        valid: false,
        status: 'not_found',
        code: 'UNKNOWN_KEY',
        httpStatus: 404,
        error: 'License key not found.',
      };
    }

    if (existing.status === 'revoked') {
      return {
        valid: false,
        status: 'revoked',
        code: 'LICENSE_REVOKED',
        httpStatus: 403,
        revokedAt: existing.revokedAt,
        error: 'This lifetime license has been revoked and is no longer valid.',
      };
    }

    if (existing.status !== 'active' || !existing.linkedDevice || !existing.linkedDevice.deviceId) {
      return {
        valid: false,
        status: 'unactivated',
        code: 'LICENSE_NOT_ACTIVATED',
        httpStatus: 403,
        error:
          'This lifetime license has not been activated yet. Activate it first via /api/licenses/activate.',
      };
    }

    if (existing.linkedDevice.deviceId !== clientDevice.deviceId) {
      return {
        valid: false,
        status: 'device_mismatch',
        code: 'DEVICE_MISMATCH',
        httpStatus: 403,
        error: `This lifetime license is bound to another phone (${existing.linkedDevice.deviceModel}). One-phone lifetime license policy is strictly enforced.`,
      };
    }

    return {
      valid: true,
      status: 'active',
      code: 'LICENSE_VALID',
      httpStatus: 200,
      license: buildSafeAndroidLicenseView(existing, nowIso),
    };
  } catch (err) {
    if (err instanceof WorkerLicenseStorageError) {
      return {
        valid: false,
        status: 'storage_error',
        code: 'STORAGE_UNAVAILABLE',
        httpStatus: 503,
        error: err.message,
      };
    }
    throw err;
  }
}

export async function validateLicenseForAndroid(
  payload: AndroidValidationRequest,
  deps: WorkerLicenseServiceDeps
): Promise<AndroidValidationResponse> {
  if (!payload || typeof payload !== 'object') {
    return {
      valid: false,
      status: 'malformed',
      code: 'MALFORMED_KEY',
      httpStatus: 400,
      error: 'Request payload is required.',
    };
  }

  const normalizedKey = normalizeLicenseKey(payload.licenseKey);
  if (!normalizedKey || !isValidLicenseKeyFormat(normalizedKey)) {
    return {
      valid: false,
      status: 'malformed',
      code: 'MALFORMED_KEY',
      httpStatus: 400,
      error: 'License key format is invalid. Expected ZOYA-XXXX-XXXX-XXXX.',
    };
  }

  const deviceValidation = validateClientDeviceInfo(payload.deviceInfo);
  if (!deviceValidation.valid || !deviceValidation.data) {
    return {
      valid: false,
      status: 'malformed',
      code: 'INVALID_DEVICE_INFO',
      httpStatus: 400,
      error: deviceValidation.error || 'A valid Android device identifier is required.',
    };
  }

  const keyHash = await hashLicenseKey(normalizedKey);
  const rawToken = typeof payload.entitlementToken === 'string' ? payload.entitlementToken.trim() : '';
  const clientDevice = deviceValidation.data;
  const nowMsFn = deps.nowMsFn ?? (() => Date.now());

  return withWorkerLicenseLock(async () => {
    const nowMs = nowMsFn();
    const nowIso = new Date(nowMs).toISOString();
    const nowSec = Math.floor(nowMs / 1000);

    try {
      const existing = await getLicenseByKeyHashFresh(deps.firestore, keyHash, nowMs);
      if (!existing) {
        return {
          valid: false,
          status: 'not_found',
          code: 'UNKNOWN_KEY',
          httpStatus: 404,
          error: 'License key not found.',
        };
      }

      if (existing.status === 'revoked') {
        return {
          valid: false,
          status: 'revoked',
          code: 'LICENSE_REVOKED',
          httpStatus: 403,
          revokedAt: existing.revokedAt,
          error: 'This lifetime license has been revoked and is no longer valid.',
        };
      }

      // Fail closed BEFORE mutating Firestore if ES256 signing is not configured
      await assertEntitlementSigningConfigured(deps.env);

      if (existing.linkedDevice && existing.linkedDevice.deviceId) {
        if (existing.linkedDevice.deviceId !== clientDevice.deviceId) {
          return {
            valid: false,
            status: 'device_mismatch',
            code: 'DEVICE_MISMATCH',
            httpStatus: 403,
            error: `This lifetime license is already bound to another phone (${existing.linkedDevice.deviceModel}). One-phone lifetime license policy is strictly enforced.`,
          };
        }

        if (existing.status === 'active') {
          const lastSeenMs = existing.lastSeenAt ? Date.parse(existing.lastSeenAt) : NaN;
          const withinWriteThrottle =
            Number.isFinite(lastSeenMs) &&
            lastSeenMs > 0 &&
            nowMs - lastSeenMs < VALIDATION_WRITE_THROTTLE_MS;
          const deviceMetadataUnchanged =
            (!clientDevice.deviceModel ||
              clientDevice.deviceModel === existing.linkedDevice.deviceModel) &&
            (!clientDevice.androidVersion ||
              clientDevice.androidVersion === existing.linkedDevice.androidVersion) &&
            (!clientDevice.appVersion ||
              clientDevice.appVersion === existing.linkedDevice.appVersion);

          if (withinWriteThrottle && deviceMetadataUnchanged) {
            const entitlementToken = await signEs256EntitlementToken(
              {
                licenseId: existing.id,
                keyHash: existing.keyHash,
                maskedKey: existing.maskedKey,
                activatedAt: existing.activatedAt || existing.updatedAt || nowIso,
                deviceId: existing.linkedDevice.deviceId,
                bindingVersion: existing.bindingVersion,
                status: 'active',
              },
              deps.env,
              nowSec
            );

            return {
              valid: true,
              status: 'active',
              code: 'LICENSE_VALID',
              httpStatus: 200,
              entitlementToken,
              license: buildSafeAndroidLicenseView(existing, nowIso),
            };
          }
        }
      } else if (
        existing.lastUnboundDeviceId &&
        existing.lastUnboundDeviceId === clientDevice.deviceId
      ) {
        return {
          valid: false,
          status: 'device_mismatch',
          code: 'DEVICE_MISMATCH',
          httpStatus: 403,
          error:
            'This device was unbound from the license and cannot automatically reclaim it. Activate the license on your new Android device first.',
        };
      }

      const db = assertFirestoreReady(deps.firestore);
      const txResult = await db.runTransaction(async (tx) => {
        const snap = await tx.get('licenses', existing.id);
        if (!snap.exists || !snap.data) {
          throw new Error('License document missing during transaction.');
        }

        const txNowMs = nowMsFn();
        const txNowIso = new Date(txNowMs).toISOString();
        const current = normalizeLicenseRecordOnRead(snap.data, txNowMs);

        if (current.status === 'revoked') {
          return { type: 'revoked' as const, revokedAt: current.revokedAt };
        }

        if (current.linkedDevice && current.linkedDevice.deviceId) {
          if (current.linkedDevice.deviceId !== clientDevice.deviceId) {
            return {
              type: 'mismatch' as const,
              boundModel: current.linkedDevice.deviceModel,
            };
          }

          const updated: LicenseRecord = sanitizeRecordForStorage({
            ...current,
            status: 'active',
            lastSeenAt: txNowIso,
            validationCount: (current.validationCount || 0) + 1,
            linkedDevice: {
              ...current.linkedDevice,
              deviceModel: clientDevice.deviceModel || current.linkedDevice.deviceModel,
              androidVersion: clientDevice.androidVersion || current.linkedDevice.androidVersion,
              appVersion: clientDevice.appVersion || current.linkedDevice.appVersion,
            },
            lastUnboundAt: current.lastUnboundAt ?? null,
            lastUserUnboundAt: current.lastUserUnboundAt ?? null,
            updatedAt: txNowIso,
            auditLog: [...(current.auditLog || [])],
          });

          tx.set('licenses', current.id, updated);
          return { type: 'success' as const, record: updated, isFirstActivation: false };
        }

        if (current.lastUnboundDeviceId && current.lastUnboundDeviceId === clientDevice.deviceId) {
          return { type: 'previous_device_unbound' as const };
        }

        const newLinkedDevice: LinkedDeviceInfo = {
          deviceId: clientDevice.deviceId,
          deviceModel: clientDevice.deviceModel,
          androidVersion: clientDevice.androidVersion,
          appVersion: clientDevice.appVersion,
          linkedAt: txNowIso,
        };

        const updatedAudit = [...(current.auditLog || [])];
        updatedAudit.push({
          id: `aud_${txNowMs}_${randomHexBytes(3)}`,
          action: 'activated',
          timestamp: txNowIso,
          actor: 'Zoya Android Phone',
          details: `Lifetime license activated and permanently bound to ${clientDevice.deviceModel} (${clientDevice.deviceId}).`,
        });

        const updated: LicenseRecord = sanitizeRecordForStorage({
          ...current,
          status: 'active',
          bindingVersion: current.bindingVersion >= 1 ? current.bindingVersion : 1,
          activatedAt: current.activatedAt || txNowIso,
          lastSeenAt: txNowIso,
          validationCount: 1,
          linkedDevice: newLinkedDevice,
          lastUnboundAt: current.lastUnboundAt ?? null,
          lastUserUnboundAt: current.lastUserUnboundAt ?? null,
          lastUnboundDeviceId: null,
          deviceFcmToken: null,
          deviceFcmTokenUpdatedAt: null,
          updatedAt: txNowIso,
          auditLog: updatedAudit,
        });

        tx.set('licenses', current.id, updated);
        return { type: 'success' as const, record: updated, isFirstActivation: true };
      });

      if (txResult.type === 'revoked') {
        return {
          valid: false,
          status: 'revoked',
          code: 'LICENSE_REVOKED',
          httpStatus: 403,
          revokedAt: txResult.revokedAt,
          error: 'This lifetime license has been revoked.',
        };
      }

      if (txResult.type === 'previous_device_unbound') {
        return {
          valid: false,
          status: 'device_mismatch',
          code: 'DEVICE_MISMATCH',
          httpStatus: 403,
          error:
            'This device was unbound from the license and cannot automatically reclaim it. Activate the license on your new Android device first.',
        };
      }

      if (txResult.type === 'mismatch') {
        return {
          valid: false,
          status: 'device_mismatch',
          code: 'DEVICE_MISMATCH',
          httpStatus: 403,
          error: `This lifetime license is already bound to another phone (${txResult.boundModel}). One-phone lifetime license policy is strictly enforced.`,
        };
      }

      const saved = txResult.record;
      const entitlementToken = await signEs256EntitlementToken(
        {
          licenseId: saved.id,
          keyHash: saved.keyHash,
          maskedKey: saved.maskedKey,
          activatedAt: saved.activatedAt || nowIso,
          deviceId: saved.linkedDevice?.deviceId || clientDevice.deviceId,
          bindingVersion: saved.bindingVersion,
          status: 'active',
        },
        deps.env,
        nowSec
      );

      return {
        valid: true,
        status: 'active',
        code: 'LICENSE_VALID',
        httpStatus: 200,
        entitlementToken,
        license: buildSafeAndroidLicenseView(saved, nowIso),
      };
    } catch (err) {
      if (err instanceof EntitlementSigningConfigurationError) {
        throw err;
      }
      if (err instanceof WorkerLicenseStorageError) {
        return buildOfflineGraceResponse({
          rawToken,
          keyHash,
          normalizedKey,
          clientDevice,
          env: deps.env,
          nowMs,
          storageErrorMessage: err.message,
        });
      }
      const wrapped = new WorkerLicenseStorageError(
        'Persistent license storage (Cloud Firestore) is unavailable.',
        err
      );
      return buildOfflineGraceResponse({
        rawToken,
        keyHash,
        normalizedKey,
        clientDevice,
        env: deps.env,
        nowMs,
        storageErrorMessage: wrapped.message,
      });
    }
  });
}

export async function getUserOwnedLicenseSummary(
  user: { googleSub: string; email: string; emailVerified: boolean },
  deps: WorkerLicenseServiceDeps
): Promise<UserAccountLicenseSummary> {
  const nowMs = (deps.nowMsFn ?? (() => Date.now()))();
  const allMatches = await findUserOwnedLicenses(deps.firestore, user, nowMs);
  const primary = selectPrimaryUserLicense(allMatches);

  if (!primary) {
    return {
      status: 'not_purchased',
      hasLicense: false,
      license: null,
      licenseCount: 0,
      linkageMode: 'user_sub_or_verified_email',
    };
  }

  const rec = primary.record;
  let encryptionConfigured = false;
  try {
    getLicenseEncryptionSecret(deps.env);
    encryptionConfigured = true;
  } catch {
    encryptionConfigured = false;
  }

  const cooldown = getUserUnbindCooldownStatus(rec, nowMs);

  return {
    status: rec.status,
    hasLicense: rec.status === 'active' || rec.status === 'unactivated',
    licenseCount: allMatches.length,
    linkageMode: 'user_sub_or_verified_email',
    license: {
      id: rec.id,
      maskedKey: rec.maskedKey,
      licenseType: rec.licenseType,
      status: rec.status,
      createdAt: rec.createdAt,
      activatedAt: rec.activatedAt,
      lastSeenAt: rec.lastSeenAt,
      revokedAt: rec.revokedAt,
      canRevealKey: Boolean(rec.encryptedKey && encryptionConfigured && rec.status !== 'revoked'),
      canUnbindDevice: Boolean(
        rec.licenseType === 'Lifetime' &&
          rec.status === 'active' &&
          rec.linkedDevice &&
          rec.linkedDevice.deviceId &&
          !cooldown.active
      ),
      lastUnboundAt: rec.lastUnboundAt ?? null,
      lastUserUnboundAt: rec.lastUserUnboundAt ?? null,
      nextUnbindAvailableAt: cooldown.active ? cooldown.nextUnbindAvailableAt : null,
      matchMethod: primary.matchMethod,
      linkedDevice: rec.linkedDevice
        ? {
            deviceModel: rec.linkedDevice.deviceModel,
            androidVersion: rec.linkedDevice.androidVersion ?? null,
            appVersion: rec.linkedDevice.appVersion ?? null,
            linkedAt: rec.linkedDevice.linkedAt,
          }
        : null,
    },
  };
}

export async function revealLicenseKeyForUser(
  licenseId: string,
  user: { googleSub: string; email: string; emailVerified: boolean },
  deps: WorkerLicenseServiceDeps
): Promise<RevealLicenseKeyResult> {
  const cleanId = sanitizeText(licenseId, 100);
  if (!cleanId) {
    return {
      success: false,
      status: 400,
      error: 'License ID is required.',
    };
  }

  const nowMs = (deps.nowMsFn ?? (() => Date.now()))();

  try {
    const license = await getLicenseByIdFresh(deps.firestore, cleanId, nowMs);
    if (!license) {
      return {
        success: false,
        status: 404,
        code: 'LICENSE_NOT_FOUND',
        error: 'License record not found.',
      };
    }

    const ownership = isLicenseOwnedByAuthenticatedUser(license, user);
    if (!ownership) {
      return {
        success: false,
        status: 403,
        code: 'UNAUTHORIZED',
        error: 'You are not authorized to access this license.',
      };
    }

    if (license.status === 'revoked') {
      return {
        success: false,
        status: 403,
        code: 'UNAUTHORIZED',
        error: 'Revoked license keys cannot be revealed.',
      };
    }

    if (!license.encryptedKey) {
      return {
        success: false,
        status: 404,
        code: 'KEY_NOT_RECOVERABLE',
        error: 'This license key cannot be recovered in plaintext.',
      };
    }

    try {
      const decryptedKey = await decryptLicenseKey(license.encryptedKey, license.id, deps.env);
      if (license.keyHash && (await hashLicenseKey(decryptedKey)) !== license.keyHash) {
        return {
          success: false,
          status: 500,
          code: 'DECRYPTION_FAILED',
          error: 'License key integrity check failed.',
        };
      }
      return {
        success: true,
        status: 200,
        licenseKey: decryptedKey,
      };
    } catch (decErr) {
      if (decErr instanceof LicenseEncryptionConfigurationError) {
        return {
          success: false,
          status: 500,
          code: 'CONFIGURATION_ERROR',
          error: 'License key decryption is currently unavailable on the server.',
        };
      }
      return {
        success: false,
        status: 500,
        code: 'DECRYPTION_FAILED',
        error: 'Failed to decrypt license key.',
      };
    }
  } catch (err) {
    if (err instanceof WorkerLicenseStorageError) {
      return {
        success: false,
        status: 503,
        code: 'STORAGE_UNAVAILABLE',
        error: err.message,
      };
    }
    throw err;
  }
}

export async function unbindLicenseDeviceForUser(
  licenseId: string | null | undefined,
  user: { googleSub: string; email: string; emailVerified: boolean },
  deps: WorkerLicenseServiceDeps
): Promise<UserUnbindDeviceResult> {
  const normalizedUserEmail = (user?.email || '').trim().toLowerCase();
  if (!user || !user.emailVerified || !normalizedUserEmail) {
    return {
      success: false,
      status: 403,
      code: 'UNAUTHORIZED',
      error: 'You are not authorized to unbind this license.',
    };
  }

  let requestedCleanId: string | null = null;
  if (licenseId !== undefined && licenseId !== null) {
    const cleanId = sanitizeText(licenseId, 100);
    if (!cleanId) {
      return {
        success: false,
        status: 400,
        error: 'License ID is required.',
      };
    }
    requestedCleanId = cleanId;
  }

  const nowMsFn = deps.nowMsFn ?? (() => Date.now());

  return withWorkerLicenseLock(async () => {
    const nowMs = nowMsFn();

    try {
      const db = assertFirestoreReady(deps.firestore);
      const ownedMatches = await findUserOwnedLicenses(db, user, nowMs);
      let targetLicenseId: string;

      if (requestedCleanId !== null) {
        const ownedTarget = ownedMatches.find((m) => m.record.id === requestedCleanId);
        if (!ownedTarget) {
          return {
            success: false,
            status: 403,
            code: 'UNAUTHORIZED',
            error: 'You are not authorized to unbind this license.',
          };
        }
        targetLicenseId = ownedTarget.record.id;
      } else {
        const primary = selectPrimaryUserLicense(ownedMatches);
        if (!primary) {
          return {
            success: false,
            status: 403,
            code: 'UNAUTHORIZED',
            error: 'You are not authorized to unbind this license.',
          };
        }
        targetLicenseId = primary.record.id;
      }

      const txResult = await db.runTransaction(async (tx) => {
        const snap = await tx.get('licenses', targetLicenseId);
        if (!snap.exists || !snap.data) {
          return { type: 'not_found' as const };
        }

        const txNowMs = nowMsFn();
        const current = normalizeLicenseRecordOnRead(snap.data, txNowMs);
        const ownership = isLicenseOwnedByAuthenticatedUser(current, user);
        if (!ownership) {
          return { type: 'unauthorized' as const };
        }

        if (current.status === 'revoked') {
          return { type: 'revoked' as const };
        }

        if (current.status !== 'active' || !current.linkedDevice || !current.linkedDevice.deviceId) {
          return { type: 'not_bound' as const };
        }

        const cooldown = getUserUnbindCooldownStatus(current, txNowMs);
        if (cooldown.active) {
          return {
            type: 'cooldown' as const,
            nextUnbindAvailableAt: cooldown.nextUnbindAvailableAt,
          };
        }

        const mutation = buildUnboundLicenseMutation({
          current,
          nowMs: txNowMs,
          initiatedBy: 'user',
          actorLabel: `Account Owner <${user.email}>`,
          auditAction: 'device_unbound',
          userSubToPersist: current.userSub || user.googleSub,
          buildAuditDetails: ({ prevDeviceLabel, nextBindingVersion }) =>
            `Device unbound by license owner (${user.email}, match: ${ownership}, binding v${nextBindingVersion}). Released from ${prevDeviceLabel}.`,
        });

        tx.set('licenses', current.id, mutation.updated);
        return {
          type: 'success' as const,
          record: mutation.updated,
          prevDeviceModel: mutation.prevDeviceModel,
          capturedDeviceId: mutation.capturedDeviceId,
          capturedFcmToken: mutation.capturedFcmToken,
          capturedBindingVersion: mutation.capturedBindingVersion,
          eventId: mutation.eventId,
        };
      });

      if (txResult.type === 'not_found') {
        return {
          success: false,
          status: 404,
          code: 'LICENSE_NOT_FOUND',
          error: 'License record not found.',
        };
      }

      if (txResult.type === 'unauthorized') {
        return {
          success: false,
          status: 403,
          code: 'UNAUTHORIZED',
          error: 'You are not authorized to unbind this license.',
        };
      }

      if (txResult.type === 'revoked') {
        return {
          success: false,
          status: 403,
          code: 'LICENSE_REVOKED',
          error: 'Revoked licenses cannot be unbound.',
        };
      }

      if (txResult.type === 'not_bound') {
        return {
          success: false,
          status: 400,
          code: 'LICENSE_NOT_BOUND',
          error: 'This license is not currently bound to an active device.',
        };
      }

      if (txResult.type === 'cooldown') {
        return {
          success: false,
          status: 429,
          code: 'UNBIND_COOLDOWN_ACTIVE',
          nextUnbindAvailableAt: txResult.nextUnbindAvailableAt,
          error: txResult.nextUnbindAvailableAt
            ? `You can unbind this license once every 24 hours. Next unbind available after ${txResult.nextUnbindAvailableAt}.`
            : 'You can unbind this license once every 24 hours. Please try again later.',
        };
      }

      const saved = txResult.record;

      // Optional non-fatal post-commit FCM dispatch hook (wired when FCM is migrated in Phase 1E)
      if (deps.onPostCommitDeviceUnbindFcm) {
        try {
          await deps.onPostCommitDeviceUnbindFcm({
            fcmToken: txResult.capturedFcmToken,
            deviceId: txResult.capturedDeviceId,
            eventId: txResult.eventId,
            eventType: 'license_unbound',
            licenseId: saved.id,
            maskedKey: saved.maskedKey,
            bindingVersion: txResult.capturedBindingVersion,
            initiatedBy: 'user',
            timestamp: saved.lastUnboundAt || saved.updatedAt,
          });
        } catch {
          // Non-fatal: unbind has already committed atomically in Firestore
        }
      }

      const licenseSummary = await getUserOwnedLicenseSummary(user, deps);
      return {
        success: true,
        status: 200,
        message: `Device "${txResult.prevDeviceModel}" has been unbound. Your license remains linked to your Google account and is ready to activate on a new Android phone.`,
        licenseSummary,
      };
    } catch (err) {
      if (err instanceof WorkerLicenseStorageError) {
        return {
          success: false,
          status: 503,
          code: 'STORAGE_UNAVAILABLE',
          error: err.message,
        };
      }
      return {
        success: false,
        status: 503,
        code: 'STORAGE_UNAVAILABLE',
        error:
          'Persistent license storage (Cloud Firestore) failed while unbinding license device.',
      };
    }
  });
}

export async function logoutLicenseForUser(
  licenseId: string,
  user: { googleSub: string; email: string; emailVerified: boolean },
  deps: WorkerLicenseServiceDeps
): Promise<UserLogoutLicenseResult> {
  const cleanId = sanitizeText(licenseId, 100);
  if (!cleanId) {
    return {
      success: false,
      status: 400,
      error: 'License ID is required.',
    };
  }

  const nowMs = (deps.nowMsFn ?? (() => Date.now()))();

  try {
    const db = assertFirestoreReady(deps.firestore);
    const snap = await db.getDocumentById('licenses', cleanId);
    if (!snap.exists || !snap.data) {
      return {
        success: false,
        status: 404,
        code: 'LICENSE_NOT_FOUND',
        error: 'License record not found.',
      };
    }

    const current = normalizeLicenseRecordOnRead(snap.data, nowMs);
    const ownership = isLicenseOwnedByAuthenticatedUser(current, user);
    if (!ownership) {
      return {
        success: false,
        status: 403,
        code: 'UNAUTHORIZED',
        error: 'You are not authorized to access or log out this license.',
      };
    }

    return {
      success: true,
      status: 200,
      loggedOut: true,
      deviceBindingPreserved: true,
      message:
        'License logged out of your website session. Your Android device binding remains active and unchanged.',
    };
  } catch (err) {
    if (err instanceof WorkerLicenseStorageError) {
      return {
        success: false,
        status: 503,
        code: 'STORAGE_UNAVAILABLE',
        error: err.message,
      };
    }
    return {
      success: false,
      status: 503,
      code: 'STORAGE_UNAVAILABLE',
      error:
        'Persistent license storage (Cloud Firestore) failed while verifying license logout.',
    };
  }
}
