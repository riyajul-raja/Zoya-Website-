/**
 * Cloudflare Worker Admin License Management & Device FCM Registration service.
 * Parity with `server/licenses.ts`:
 * - computeLicenseStats, getAllLicenses, getLicenseById, createLifetimeLicense
 * - revealLicenseKeyByAdmin, rebindLicenseDeviceByAdmin, restoreOwnerDeviceBindingByAdmin, revokeLicense
 * - registerLicenseDeviceFcmToken
 */

import type { AdminUser } from '../admin/auth';
import {
  type LicenseFcmNotificationResult,
  type LicenseFcmTestSender,
  sendLicenseDeviceFcmNotification,
} from '../fcm/service';
import type { FetchLike } from '../firestore/auth';
import type { WorkerFirestoreAdapter } from '../firestore/adapter';
import type { WorkerEnv } from '../types';
import {
  LicenseEncryptionConfigurationError,
  decryptLicenseKey,
  encryptLicenseKey,
  generateCryptographicLicenseKey,
  hashLicenseKey,
  isValidLicenseKeyFormat,
  maskLicenseKey,
  normalizeLicenseKey,
  randomHexBytes,
} from './crypto';
import {
  type LicenseAuditEntry,
  type LicenseRecord,
  type LinkedDeviceInfo,
  type RevealLicenseKeyResult,
  WorkerLicenseStorageError,
  assertFirestoreReady,
  buildUnboundLicenseMutation,
  getLicenseByIdFresh,
  getLicenseByKeyHashFresh,
  isValidDeviceId,
  isValidFcmRegistrationToken,
  normalizeLicenseRecordOnRead,
  sanitizeLicenseForResponse,
  sanitizeRecordForStorage,
  sanitizeText,
  withWorkerLicenseLock,
} from './service';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const CANONICAL_OWNER_EMAIL = 'riyajulansari113b@gmail.com';
export const CANONICAL_OWNER_DEVICE_MODEL = 'Realme P1 5G';
export const CANONICAL_OWNER_HARDWARE_MODEL_CODE = 'RMX3870';

export interface LicenseSummaryStats {
  total: number;
  activated: number;
  unactivated: number;
  revoked: number;
}

export interface AdminLicenseServiceDeps {
  firestore: WorkerFirestoreAdapter | null;
  env: Partial<WorkerEnv>;
  fetchFn?: FetchLike;
  nowMsFn?: () => number;
  licenseFcmTestSender?: LicenseFcmTestSender | null;
}

export function computeLicenseStats(licenses: LicenseRecord[]): LicenseSummaryStats {
  let activated = 0;
  let unactivated = 0;
  let revoked = 0;

  for (const lic of licenses) {
    if (lic.status === 'active') {
      activated += 1;
    } else if (lic.status === 'revoked') {
      revoked += 1;
    } else {
      unactivated += 1;
    }
  }

  return {
    total: licenses.length,
    activated,
    unactivated,
    revoked,
  };
}

export async function getAllLicenses(
  deps: Pick<AdminLicenseServiceDeps, 'firestore' | 'nowMsFn'>
): Promise<LicenseRecord[]> {
  const db = assertFirestoreReady(deps.firestore);
  const nowMs = (deps.nowMsFn ?? (() => Date.now()))();

  try {
    const docs = await db.getCollectionDocs('licenses');
    const all: LicenseRecord[] = [];
    for (const docSnap of docs) {
      const data = docSnap.data;
      if (data && data.id && data.keyHash) {
        all.push(normalizeLicenseRecordOnRead(data, nowMs));
      }
    }
    all.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    return all;
  } catch (err) {
    if (err instanceof WorkerLicenseStorageError) {
      throw err;
    }
    throw new WorkerLicenseStorageError(
      'Persistent license storage (Cloud Firestore) is unavailable. Could not retrieve licenses.',
      err
    );
  }
}

export async function getLicenseById(
  licenseId: string,
  deps: Pick<AdminLicenseServiceDeps, 'firestore' | 'nowMsFn'>
): Promise<LicenseRecord | null> {
  const nowMs = (deps.nowMsFn ?? (() => Date.now()))();
  return getLicenseByIdFresh(deps.firestore, licenseId, nowMs);
}

export interface CreateLicenseInput {
  customerName?: unknown;
  customerEmail?: unknown;
  licenseType?: unknown;
}

export interface PreparedLifetimeLicenseRecord {
  rawKey: string;
  record: LicenseRecord;
}

/**
 * Generates a unique cryptographic ZOYA-XXXX-XXXX-XXXX key, hashes it, encrypts it
 * with AES-256-GCM (AAD-bound to licenseId), and returns a storage-sanitized LicenseRecord.
 * Shared by manual admin issuance and automated server-verified payment fulfillment.
 */
export async function prepareNewLifetimeLicenseRecord(
  params: {
    customerName: string;
    customerEmail: string;
    userSub?: string | null;
    createdBy: { email: string; name: string };
    actorLabel: string;
    auditDetails: string;
    nowMs: number;
    customKeyGenerator?: () => string;
  },
  deps: Pick<AdminLicenseServiceDeps, 'firestore' | 'env'>
): Promise<
  | { success: true; data: PreparedLifetimeLicenseRecord }
  | { success: false; status: number; code?: string; error: string }
> {
  const db = assertFirestoreReady(deps.firestore);
  const keyGen = params.customKeyGenerator || generateCryptographicLicenseKey;
  let rawKey = '';
  let keyHash = '';
  const MAX_ATTEMPTS = 10;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const candidate = normalizeLicenseKey(keyGen());
    if (!isValidLicenseKeyFormat(candidate)) {
      continue;
    }
    const candidateHash = await hashLicenseKey(candidate);
    const existingRecord = await getLicenseByKeyHashFresh(db, candidateHash, params.nowMs);
    if (!existingRecord) {
      rawKey = candidate;
      keyHash = candidateHash;
      break;
    }
  }

  if (!rawKey || !keyHash) {
    return {
      success: false,
      status: 500,
      code: 'KEY_GENERATION_FAILED',
      error: 'Failed to generate a unique cryptographic license key after multiple attempts.',
    };
  }

  const { maskedKey, keyLastFour } = maskLicenseKey(rawKey);
  const nowIso = new Date(params.nowMs).toISOString();
  const licenseId = `lic_${params.nowMs}_${randomHexBytes(4)}`;

  const auditLog: LicenseAuditEntry[] = [
    {
      id: `aud_${params.nowMs}_${randomHexBytes(3)}`,
      action: 'created',
      timestamp: nowIso,
      actor: params.actorLabel,
      details: params.auditDetails.replace('{{maskedKey}}', maskedKey),
    },
  ];

  let encryptedKey: string | null = null;
  try {
    encryptedKey = await encryptLicenseKey(rawKey, licenseId, deps.env);
  } catch (encErr) {
    if (encErr instanceof LicenseEncryptionConfigurationError) {
      return {
        success: false,
        status: 500,
        code: 'ENCRYPTION_NOT_CONFIGURED',
        error:
          'License creation failed: LICENSE_KEY_ENCRYPTION_SECRET is not configured on the server. Server fails closed per security policy.',
      };
    }
    throw encErr;
  }

  const record: LicenseRecord = sanitizeRecordForStorage({
    id: licenseId,
    keyHash,
    maskedKey,
    keyLastFour,
    encryptedKey,
    customerName: params.customerName,
    customerEmail: params.customerEmail,
    ...(params.userSub ? { userSub: params.userSub } : {}),
    licenseType: 'Lifetime',
    status: 'unactivated',
    createdBy: {
      email: params.createdBy.email,
      name: params.createdBy.name,
    },
    createdAt: nowIso,
    updatedAt: nowIso,
    activatedAt: null,
    revokedAt: null,
    revokedBy: null,
    revokeReason: null,
    linkedDevice: null,
    lastSeenAt: null,
    validationCount: 0,
    bindingVersion: 1,
    lastUnboundAt: null,
    lastUserUnboundAt: null,
    unbindCount: 0,
    lastUnboundDeviceId: null,
    deviceFcmToken: null,
    deviceFcmTokenUpdatedAt: null,
    auditLog,
  });

  return {
    success: true,
    data: {
      rawKey,
      record,
    },
  };
}

export async function createLifetimeLicense(
  input: CreateLicenseInput,
  admin: AdminUser,
  deps: AdminLicenseServiceDeps,
  customKeyGenerator?: () => string
): Promise<
  | { success: true; generatedKey: string; license: LicenseRecord }
  | { success: false; status: number; error: string }
> {
  if (!admin || admin.role !== 'admin') {
    return { success: false, status: 401, error: 'Unauthorized administrator session.' };
  }

  if (!input || typeof input !== 'object') {
    return { success: false, status: 400, error: 'Invalid license creation payload.' };
  }

  const customerName = sanitizeText(input.customerName, 120);
  const customerEmail = sanitizeText(input.customerEmail, 160).toLowerCase();
  const licenseTypeRaw =
    input.licenseType !== undefined && input.licenseType !== null
      ? sanitizeText(input.licenseType, 40)
      : 'Lifetime';

  if (!customerName || customerName.length < 2) {
    return {
      success: false,
      status: 400,
      error: 'Customer name is required (minimum 2 characters).',
    };
  }

  if (!customerEmail || !EMAIL_REGEX.test(customerEmail)) {
    return {
      success: false,
      status: 400,
      error: 'A valid customer email address is required.',
    };
  }

  if (licenseTypeRaw !== 'Lifetime') {
    return {
      success: false,
      status: 400,
      error: 'Only Lifetime licenses are supported.',
    };
  }

  const nowMsFn = deps.nowMsFn ?? (() => Date.now());

  return withWorkerLicenseLock(async () => {
    try {
      const db = assertFirestoreReady(deps.firestore);
      const nowMs = nowMsFn();
      const actorLabel = `${admin.name} <${admin.email}>`;

      const prepared = await prepareNewLifetimeLicenseRecord(
        {
          customerName,
          customerEmail,
          createdBy: {
            email: admin.email,
            name: admin.name,
          },
          actorLabel,
          auditDetails: `Created Lifetime license ({{maskedKey}}) for ${customerName} (${customerEmail}) in Unactivated status.`,
          nowMs,
          customKeyGenerator,
        },
        deps
      );

      if (!prepared.success) {
        return {
          success: false,
          status: prepared.status,
          error: prepared.error,
        };
      }

      await db.setDocumentById('licenses', prepared.data.record.id, prepared.data.record);

      return {
        success: true,
        generatedKey: prepared.data.rawKey,
        license: prepared.data.record,
      };
    } catch (err) {
      if (err instanceof WorkerLicenseStorageError) {
        return {
          success: false,
          status: 503,
          error: err.message,
        };
      }
      throw new WorkerLicenseStorageError(
        'Persistent license storage (Cloud Firestore) failed to save license record.',
        err
      );
    }
  });
}

export interface ReplaceLicenseKeyInput {
  confirm?: unknown;
  reason?: unknown;
}

export async function replaceLicenseKeyByAdmin(
  licenseId: string,
  input: ReplaceLicenseKeyInput,
  admin: AdminUser,
  deps: AdminLicenseServiceDeps
): Promise<
  | { success: true; generatedKey: string; license: LicenseRecord }
  | { success: false; status: number; error: string; code?: string }
> {
  if (!admin || admin.role !== 'admin') {
    return { success: false, status: 401, code: 'UNAUTHORIZED', error: 'Unauthorized administrator session.' };
  }

  const cleanId = sanitizeText(licenseId, 100);
  if (!cleanId) {
    return { success: false, status: 400, error: 'License ID is required.' };
  }

  if (!input || input.confirm !== true) {
    return {
      success: false,
      status: 400,
      code: 'EXPLICIT_CONFIRMATION_REQUIRED',
      error: 'Explicit confirmation (confirm: true) is required to replace a license key.',
    };
  }

  const reason = sanitizeText(input.reason, 300) || 'Admin replaced unrecoverable legacy license key';
  const nowMsFn = deps.nowMsFn ?? (() => Date.now());

  return withWorkerLicenseLock(async () => {
    try {
      const db = assertFirestoreReady(deps.firestore);
      const nowMs = nowMsFn();
      const nowIso = new Date(nowMs).toISOString();

      let rawKey = '';
      let keyHash = '';
      const MAX_ATTEMPTS = 10;

      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        const candidate = normalizeLicenseKey(generateCryptographicLicenseKey());
        if (!isValidLicenseKeyFormat(candidate)) {
          continue;
        }
        const candidateHash = await hashLicenseKey(candidate);
        const existingRecord = await getLicenseByKeyHashFresh(db, candidateHash, nowMs);
        if (!existingRecord) {
          rawKey = candidate;
          keyHash = candidateHash;
          break;
        }
      }

      if (!rawKey || !keyHash) {
        return {
          success: false,
          status: 500,
          error: 'Failed to generate a unique replacement cryptographic license key after multiple attempts.',
        };
      }

      const { maskedKey, keyLastFour } = maskLicenseKey(rawKey);
      let encryptedKey: string;
      try {
        encryptedKey = await encryptLicenseKey(rawKey, cleanId, deps.env);
      } catch (encErr) {
        if (encErr instanceof LicenseEncryptionConfigurationError) {
          return {
            success: false,
            status: 500,
            code: 'ENCRYPTION_NOT_CONFIGURED',
            error: 'License encryption is not configured on the server.',
          };
        }
        throw encErr;
      }

      const txResult = await db.runTransaction(async (tx) => {
        const snap = await tx.get('licenses', cleanId);
        if (!snap.exists || !snap.data) {
          return { type: 'not_found' as const };
        }

        const txNowMs = nowMsFn();
        const current = normalizeLicenseRecordOnRead(snap.data, txNowMs);
        if (current.status === 'revoked') {
          return { type: 'revoked' as const };
        }

        const actorLabel = `${admin.name} <${admin.email}>`;
        const auditEntry: LicenseAuditEntry = {
          id: `aud_${txNowMs}_${randomHexBytes(3)}`,
          action: 'created',
          timestamp: nowIso,
          actor: actorLabel,
          details: `Replaced unrecoverable legacy license key with new secure key (${maskedKey}). Old key invalidated. Reason: ${reason}`,
        };

        const updated: LicenseRecord = sanitizeRecordForStorage({
          ...current,
          keyHash,
          maskedKey,
          keyLastFour,
          encryptedKey,
          updatedAt: nowIso,
          auditLog: [...(current.auditLog || []), auditEntry],
        });

        tx.set('licenses', current.id, updated);
        return { type: 'success' as const, record: updated };
      });

      if (txResult.type === 'not_found') {
        return { success: false, status: 404, code: 'LICENSE_NOT_FOUND', error: 'License record not found.' };
      }
      if (txResult.type === 'revoked') {
        return { success: false, status: 400, code: 'LICENSE_REVOKED', error: 'Cannot replace key for a revoked license.' };
      }

      const saved = txResult.record;
      return {
        success: true,
        generatedKey: rawKey,
        license: saved,
      };
    } catch (err) {
      if (err instanceof WorkerLicenseStorageError) {
        return { success: false, status: 503, code: 'STORAGE_UNAVAILABLE', error: err.message };
      }
      throw new WorkerLicenseStorageError(
        'Persistent license storage (Cloud Firestore) failed while replacing license key.',
        err
      );
    }
  });
}

export async function revealLicenseKeyByAdmin(
  licenseId: string,
  admin: AdminUser,
  deps: AdminLicenseServiceDeps
): Promise<RevealLicenseKeyResult> {
  if (!admin || admin.role !== 'admin') {
    return {
      success: false,
      status: 401,
      code: 'UNAUTHORIZED',
      error: 'Unauthorized administrator session.',
    };
  }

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

    if (!license.encryptedKey) {
      return {
        success: false,
        status: 404,
        code: 'KEY_NOT_RECOVERABLE',
        error:
          'This license key was generated prior to reversible encryption. Per security architecture, the original key cannot be recovered.',
      };
    }

    try {
      const decryptedKey = await decryptLicenseKey(license.encryptedKey, license.id, deps.env);
      if (license.keyHash && (await hashLicenseKey(decryptedKey)) !== license.keyHash) {
        return {
          success: false,
          status: 500,
          code: 'DECRYPTION_FAILED',
          error:
            'License key decryption failed: decrypted key does not match stored license integrity hash.',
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
          error: decErr.message,
        };
      }
      const rawReason = decErr instanceof Error ? decErr.message : '';
      const isAuthMismatch =
        rawReason.includes('authenticate data') || rawReason.includes('Unsupported state');
      return {
        success: false,
        status: 500,
        code: 'DECRYPTION_FAILED',
        error: isAuthMismatch
          ? 'License key decryption failed: AES-256-GCM authentication tag verification failed. Ensure LICENSE_KEY_ENCRYPTION_SECRET matches the secret used when this license was encrypted.'
          : 'Failed to decrypt license key. Ciphertext may be corrupted, tampered, or encrypted with a different secret.',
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

export async function rebindLicenseDeviceByAdmin(
  licenseId: string,
  input: { reason?: unknown },
  admin: AdminUser,
  deps: AdminLicenseServiceDeps
): Promise<
  | { success: true; license: LicenseRecord; fcmNotification?: LicenseFcmNotificationResult }
  | { success: false; status: number; error: string; code?: string }
> {
  if (!admin || admin.role !== 'admin') {
    return {
      success: false,
      status: 401,
      code: 'UNAUTHORIZED',
      error: 'Unauthorized administrator session.',
    };
  }

  const cleanId = sanitizeText(licenseId, 100);
  if (!cleanId) {
    return { success: false, status: 400, error: 'License ID is required.' };
  }

  const reason = sanitizeText(input?.reason, 300);
  if (!reason || reason.length < 3) {
    return {
      success: false,
      status: 400,
      error:
        'Administrator authorization reason is required to unbind/rebind a device (minimum 3 characters).',
    };
  }

  const nowMsFn = deps.nowMsFn ?? (() => Date.now());

  return withWorkerLicenseLock(async () => {
    try {
      const db = assertFirestoreReady(deps.firestore);

      const txResult = await db.runTransaction(async (tx) => {
        const snap = await tx.get('licenses', cleanId);
        if (!snap.exists || !snap.data) {
          return { type: 'not_found' as const };
        }

        const txNowMs = nowMsFn();
        const current = normalizeLicenseRecordOnRead(snap.data, txNowMs);
        if (current.status === 'revoked') {
          return { type: 'revoked' as const };
        }

        if (current.status !== 'active' || !current.linkedDevice || !current.linkedDevice.deviceId) {
          return { type: 'not_bound' as const };
        }

        const actorLabel = `${admin.name} <${admin.email}>`;
        const mutation = buildUnboundLicenseMutation({
          current,
          nowMs: txNowMs,
          initiatedBy: 'admin',
          actorLabel,
          auditAction: 'device_rebound',
          buildAuditDetails: ({ prevDeviceLabel, nextBindingVersion }) =>
            `Device unbound/rebound by ${admin.name} (binding v${nextBindingVersion}). Released from ${prevDeviceLabel}. Reason: ${reason}`,
        });

        tx.set('licenses', current.id, mutation.updated);
        return {
          type: 'success' as const,
          record: mutation.updated,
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

      if (txResult.type === 'revoked') {
        return {
          success: false,
          status: 400,
          code: 'LICENSE_REVOKED',
          error: 'Cannot unbind or rebind a revoked license.',
        };
      }

      if (txResult.type === 'not_bound') {
        return {
          success: false,
          status: 400,
          code: 'LICENSE_NOT_BOUND',
          error: 'This license does not currently have an active bound device to unbind.',
        };
      }

      const saved = txResult.record;

      let fcmNotification: LicenseFcmNotificationResult | undefined;
      try {
        fcmNotification = await sendLicenseDeviceFcmNotification(
          {
            fcmToken: txResult.capturedFcmToken,
            deviceId: txResult.capturedDeviceId,
            eventId: txResult.eventId,
            eventType: 'license_unbound',
            licenseId: saved.id,
            maskedKey: saved.maskedKey,
            bindingVersion: txResult.capturedBindingVersion,
            initiatedBy: 'admin',
            timestamp: saved.lastUnboundAt || saved.updatedAt,
          },
          {
            firestore: db,
            env: deps.env,
            fetchFn: deps.fetchFn,
            nowMsFn,
            licenseFcmTestSender: deps.licenseFcmTestSender,
          }
        );
      } catch {
        // Non-fatal: unbind has already committed atomically in Firestore
      }

      return {
        success: true,
        license: sanitizeLicenseForResponse(saved),
        fcmNotification,
      };
    } catch (err) {
      if (err instanceof WorkerLicenseStorageError) {
        return { success: false, status: 503, code: 'STORAGE_UNAVAILABLE', error: err.message };
      }
      return {
        success: false,
        status: 503,
        code: 'STORAGE_UNAVAILABLE',
        error: 'Persistent license storage (Cloud Firestore) failed while unbinding license device.',
      };
    }
  });
}

export async function revokeLicense(
  licenseId: string,
  input: { reason?: unknown },
  admin: AdminUser,
  deps: AdminLicenseServiceDeps
): Promise<
  | { success: true; license: LicenseRecord; fcmNotification?: LicenseFcmNotificationResult }
  | { success: false; status: number; error: string; code?: string }
> {
  if (!admin || admin.role !== 'admin') {
    return {
      success: false,
      status: 401,
      code: 'UNAUTHORIZED',
      error: 'Unauthorized administrator session.',
    };
  }

  const cleanId = sanitizeText(licenseId, 100);
  if (!cleanId) {
    return { success: false, status: 400, error: 'License ID is required.' };
  }

  const nowMsFn = deps.nowMsFn ?? (() => Date.now());

  return withWorkerLicenseLock(async () => {
    try {
      const db = assertFirestoreReady(deps.firestore);

      const txResult = await db.runTransaction(async (tx) => {
        const snap = await tx.get('licenses', cleanId);
        if (!snap.exists || !snap.data) {
          return { type: 'not_found' as const };
        }

        const txNowMs = nowMsFn();
        const current = normalizeLicenseRecordOnRead(snap.data, txNowMs);
        if (current.status === 'revoked') {
          return { type: 'already_revoked' as const };
        }

        const reason = sanitizeText(input?.reason, 300) || 'Revoked by administrator';
        const nowIso = new Date(txNowMs).toISOString();
        const actorLabel = `${admin.name} <${admin.email}>`;
        const hasActiveBoundDevice = Boolean(
          current.status === 'active' && current.linkedDevice && current.linkedDevice.deviceId
        );
        const capturedDeviceId = hasActiveBoundDevice ? current.linkedDevice!.deviceId : null;
        const capturedFcmToken = hasActiveBoundDevice ? current.deviceFcmToken || null : null;
        const capturedBindingVersion = current.bindingVersion >= 1 ? current.bindingVersion : 1;
        const nextBindingVersion = capturedBindingVersion + 1;
        const eventId = `evt_${crypto.randomUUID()}`;

        const auditEntry: LicenseAuditEntry = {
          id: `aud_${txNowMs}_${randomHexBytes(3)}`,
          action: 'revoked',
          timestamp: nowIso,
          actor: actorLabel,
          details: `License revoked by ${admin.name}. Reason: ${reason}`,
        };

        const updated: LicenseRecord = sanitizeRecordForStorage({
          ...current,
          status: 'revoked',
          bindingVersion: nextBindingVersion,
          revokedAt: nowIso,
          revokedBy: {
            email: admin.email,
            name: admin.name,
          },
          revokeReason: reason,
          deviceFcmToken: null,
          deviceFcmTokenUpdatedAt: null,
          updatedAt: nowIso,
          auditLog: [...(current.auditLog || []), auditEntry],
        });

        tx.set('licenses', current.id, updated);
        return {
          type: 'success' as const,
          record: updated,
          capturedDeviceId,
          capturedFcmToken,
          capturedBindingVersion,
          eventId,
        };
      });

      if (txResult.type === 'not_found') {
        return { success: false, status: 404, error: 'License record not found.' };
      }

      if (txResult.type === 'already_revoked') {
        return {
          success: false,
          status: 400,
          error: 'This license is already revoked.',
        };
      }

      const saved = txResult.record;

      let fcmNotification: LicenseFcmNotificationResult | undefined;
      try {
        fcmNotification = await sendLicenseDeviceFcmNotification(
          {
            fcmToken: txResult.capturedFcmToken,
            deviceId: txResult.capturedDeviceId,
            eventId: txResult.eventId,
            eventType: 'license_revoked',
            licenseId: saved.id,
            maskedKey: saved.maskedKey,
            bindingVersion: txResult.capturedBindingVersion,
            initiatedBy: 'admin',
            timestamp: saved.revokedAt || saved.updatedAt,
          },
          {
            firestore: db,
            env: deps.env,
            fetchFn: deps.fetchFn,
            nowMsFn,
            licenseFcmTestSender: deps.licenseFcmTestSender,
          }
        );
      } catch {
        // Non-fatal: revocation has already committed atomically in Firestore
      }

      return {
        success: true,
        license: sanitizeLicenseForResponse(saved),
        fcmNotification,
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
        error: 'Persistent license storage (Cloud Firestore) failed while revoking license.',
      };
    }
  });
}

export function normalizeCanonicalOwnerDeviceModel(rawModel: string | null | undefined): string {
  const trimmed = typeof rawModel === 'string' ? rawModel.trim().replace(/\s+/g, ' ') : '';
  if (!trimmed) return '';
  if (trimmed === CANONICAL_OWNER_DEVICE_MODEL || /^(?:realme\s+)?RMX3870$/i.test(trimmed)) {
    return CANONICAL_OWNER_DEVICE_MODEL;
  }
  return trimmed;
}

export interface RestoreOwnerDeviceBindingInput {
  deviceId?: unknown;
  expectedDeviceModel?: unknown;
  androidVersion?: unknown;
  appVersion?: unknown;
  reason?: unknown;
}

export type RestoreOwnerDeviceBindingResult =
  | { success: true; license: LicenseRecord }
  | {
      success: false;
      status: number;
      error: string;
      code?:
        | 'UNAUTHORIZED'
        | 'LICENSE_NOT_FOUND'
        | 'LICENSE_REVOKED'
        | 'FORBIDDEN_NON_OWNER'
        | 'ALREADY_BOUND_TO_DEVICE'
        | 'BOUND_TO_DIFFERENT_DEVICE'
        | 'UNVERIFIABLE_DEVICE_IDENTITY'
        | 'DEVICE_IDENTITY_MISMATCH'
        | 'STORAGE_UNAVAILABLE';
    };

function extractVerifiedUnboundDeviceFromAudit(
  record: LicenseRecord,
  expectedDeviceId: string
): { deviceId: string; deviceModel: string; rawDeviceModel: string } | null {
  const entries = Array.isArray(record.auditLog) ? [...record.auditLog].reverse() : [];
  const patterns = [
    /Released from (.+?) \(([^()]+)\)\./i,
    /permanently bound to (.+?) \(([^()]+)\)\./i,
    /Verified owner device binding restored to (.+?) \(([^()]+)\)/i,
  ];

  for (const entry of entries) {
    const details = typeof entry?.details === 'string' ? entry.details : '';
    for (const regex of patterns) {
      const match = details.match(regex);
      if (match) {
        const rawModel = match[1]?.trim() || '';
        const id = match[2]?.trim() || '';
        if (id === expectedDeviceId && rawModel.length >= 2) {
          return {
            deviceId: id,
            deviceModel: normalizeCanonicalOwnerDeviceModel(rawModel),
            rawDeviceModel: rawModel,
          };
        }
      }
    }
  }
  return null;
}

export async function restoreOwnerDeviceBindingByAdmin(
  licenseId: string,
  input: RestoreOwnerDeviceBindingInput,
  admin: AdminUser,
  deps: AdminLicenseServiceDeps
): Promise<RestoreOwnerDeviceBindingResult> {
  if (!admin || admin.role !== 'admin') {
    return {
      success: false,
      status: 401,
      code: 'UNAUTHORIZED',
      error: 'Unauthorized administrator session.',
    };
  }

  const cleanId = sanitizeText(licenseId, 100);
  if (!cleanId) {
    return {
      success: false,
      status: 400,
      error: 'License ID is required.',
    };
  }

  if (!isValidDeviceId(input?.deviceId)) {
    return {
      success: false,
      status: 400,
      code: 'UNVERIFIABLE_DEVICE_IDENTITY',
      error:
        'A valid, verified Android deviceId is required to restore an owner device binding. Device IDs are never guessed or fabricated.',
    };
  }

  const requestedDeviceId = String(input.deviceId).trim();
  const expectedModel =
    typeof input?.expectedDeviceModel === 'string' ? input.expectedDeviceModel.trim() : '';
  const reason =
    sanitizeText(input?.reason, 300) ||
    'Restored verified owner device binding after accidental test unbind';
  const nowMsFn = deps.nowMsFn ?? (() => Date.now());

  return withWorkerLicenseLock(async () => {
    try {
      const db = assertFirestoreReady(deps.firestore);

      const txResult = await db.runTransaction(async (tx) => {
        const snap = await tx.get('licenses', cleanId);
        if (!snap.exists || !snap.data) {
          return { type: 'not_found' as const };
        }

        const txNowMs = nowMsFn();
        const current = normalizeLicenseRecordOnRead(snap.data, txNowMs);
        if (current.status === 'revoked') {
          return { type: 'revoked' as const };
        }

        const normalizedOwnerEmail = (current.customerEmail || '').trim().toLowerCase();
        if (normalizedOwnerEmail !== CANONICAL_OWNER_EMAIL) {
          return { type: 'non_owner' as const };
        }

        if (current.status === 'active' && current.linkedDevice && current.linkedDevice.deviceId) {
          if (current.linkedDevice.deviceId === requestedDeviceId) {
            return { type: 'already_bound_same' as const };
          }
          return { type: 'bound_different' as const };
        }

        if (!expectedModel || expectedModel !== CANONICAL_OWNER_DEVICE_MODEL) {
          return {
            type: 'mismatch' as const,
            reason: `Owner device restoration requires expectedDeviceModel to equal exactly "${CANONICAL_OWNER_DEVICE_MODEL}".`,
          };
        }

        if (!current.lastUnboundDeviceId) {
          return {
            type: 'unverifiable' as const,
            reason: 'License record does not have a recorded lastUnboundDeviceId to verify against.',
          };
        }

        if (current.lastUnboundDeviceId !== requestedDeviceId) {
          return {
            type: 'mismatch' as const,
            reason: 'Supplied deviceId does not match the license record lastUnboundDeviceId.',
          };
        }

        const auditDevice = extractVerifiedUnboundDeviceFromAudit(current, requestedDeviceId);
        if (!auditDevice) {
          return {
            type: 'unverifiable' as const,
            reason:
              'Could not corroborate the unbound device identity and model in the license audit history.',
          };
        }

        if (
          auditDevice.deviceModel !== CANONICAL_OWNER_DEVICE_MODEL ||
          auditDevice.deviceModel !== expectedModel
        ) {
          return {
            type: 'mismatch' as const,
            reason: `Verified audit history device model ("${auditDevice.deviceModel}") does not match the required model ("${CANONICAL_OWNER_DEVICE_MODEL}").`,
          };
        }

        const nowIso = new Date(txNowMs).toISOString();
        const actorLabel = `${admin.name} <${admin.email}>`;
        const safeBindingVersion = current.bindingVersion >= 1 ? current.bindingVersion : 1;

        const restoredLinkedDevice: LinkedDeviceInfo = {
          deviceId: auditDevice.deviceId,
          deviceModel: auditDevice.deviceModel,
          androidVersion:
            typeof input?.androidVersion === 'string' && input.androidVersion.trim()
              ? input.androidVersion.trim().slice(0, 60)
              : null,
          appVersion:
            typeof input?.appVersion === 'string' && input.appVersion.trim()
              ? input.appVersion.trim().slice(0, 60)
              : null,
          linkedAt: nowIso,
        };

        const auditEntry: LicenseAuditEntry = {
          id: `aud_${txNowMs}_${randomHexBytes(3)}`,
          action: 'activated',
          timestamp: nowIso,
          actor: actorLabel,
          details: `Verified owner device binding restored to ${auditDevice.deviceModel} (${auditDevice.deviceId}) (binding v${safeBindingVersion}). Reason: ${reason}`,
        };

        const updated: LicenseRecord = sanitizeRecordForStorage({
          ...current,
          status: 'active',
          linkedDevice: restoredLinkedDevice,
          lastUnboundDeviceId: null,
          activatedAt: current.activatedAt || nowIso,
          lastSeenAt: nowIso,
          bindingVersion: safeBindingVersion,
          updatedAt: nowIso,
          auditLog: [...(current.auditLog || []), auditEntry],
        });

        tx.set('licenses', current.id, updated);
        return {
          type: 'success' as const,
          record: updated,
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

      if (txResult.type === 'revoked') {
        return {
          success: false,
          status: 400,
          code: 'LICENSE_REVOKED',
          error: 'Cannot restore device binding on a revoked license.',
        };
      }

      if (txResult.type === 'non_owner') {
        return {
          success: false,
          status: 403,
          code: 'FORBIDDEN_NON_OWNER',
          error:
            'Owner-device restoration is strictly restricted to the verified owner account. Arbitrary users cannot reclaim previously unbound devices.',
        };
      }

      if (txResult.type === 'already_bound_same') {
        return {
          success: false,
          status: 400,
          code: 'ALREADY_BOUND_TO_DEVICE',
          error: 'This license is already actively bound to this verified device.',
        };
      }

      if (txResult.type === 'bound_different') {
        return {
          success: false,
          status: 409,
          code: 'BOUND_TO_DIFFERENT_DEVICE',
          error: 'This license is currently actively bound to another device.',
        };
      }

      if (txResult.type === 'unverifiable') {
        return {
          success: false,
          status: 400,
          code: 'UNVERIFIABLE_DEVICE_IDENTITY',
          error: txResult.reason,
        };
      }

      if (txResult.type === 'mismatch') {
        return {
          success: false,
          status: 403,
          code: 'DEVICE_IDENTITY_MISMATCH',
          error: txResult.reason,
        };
      }

      return {
        success: true,
        license: sanitizeLicenseForResponse(txResult.record),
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
          'Persistent license storage (Cloud Firestore) failed while restoring owner device binding.',
      };
    }
  });
}

export interface RegisterLicenseFcmTokenRequest {
  licenseKey?: unknown;
  deviceId?: unknown;
  deviceInfo?: { deviceId?: unknown } | null;
  fcmToken?: unknown;
  token?: unknown;
}

export interface RegisterLicenseFcmTokenResponse {
  success: boolean;
  httpStatus: number;
  registered?: boolean;
  replaced?: boolean;
  updatedAt?: string;
  code?:
    | 'FCM_TOKEN_REGISTERED'
    | 'MALFORMED_KEY'
    | 'INVALID_DEVICE_INFO'
    | 'INVALID_FCM_TOKEN'
    | 'UNKNOWN_KEY'
    | 'LICENSE_UNACTIVATED'
    | 'LICENSE_REVOKED'
    | 'DEVICE_MISMATCH'
    | 'STORAGE_UNAVAILABLE';
  error?: string;
}

export async function registerLicenseDeviceFcmToken(
  payload: RegisterLicenseFcmTokenRequest,
  deps: Pick<AdminLicenseServiceDeps, 'firestore' | 'nowMsFn'>
): Promise<RegisterLicenseFcmTokenResponse> {
  if (!payload || typeof payload !== 'object') {
    return {
      success: false,
      httpStatus: 400,
      code: 'MALFORMED_KEY',
      error: 'Request payload is required.',
    };
  }

  const normalizedKey = normalizeLicenseKey(payload.licenseKey);
  if (!normalizedKey || !isValidLicenseKeyFormat(normalizedKey)) {
    return {
      success: false,
      httpStatus: 400,
      code: 'MALFORMED_KEY',
      error: 'License key format is invalid. Expected ZOYA-XXXX-XXXX-XXXX.',
    };
  }

  const rawDeviceId =
    payload.deviceId !== undefined
      ? payload.deviceId
      : payload.deviceInfo && typeof payload.deviceInfo === 'object'
        ? payload.deviceInfo.deviceId
        : undefined;

  if (!isValidDeviceId(rawDeviceId)) {
    return {
      success: false,
      httpStatus: 400,
      code: 'INVALID_DEVICE_INFO',
      error: 'A valid Android deviceId is required.',
    };
  }
  const cleanDeviceId = String(rawDeviceId).trim();

  const rawFcmToken = payload.fcmToken !== undefined ? payload.fcmToken : payload.token;
  if (!isValidFcmRegistrationToken(rawFcmToken)) {
    return {
      success: false,
      httpStatus: 400,
      code: 'INVALID_FCM_TOKEN',
      error: 'A valid FCM registration token is required.',
    };
  }
  const cleanFcmToken = String(rawFcmToken).trim();

  const keyHash = await hashLicenseKey(normalizedKey);
  const nowMsFn = deps.nowMsFn ?? (() => Date.now());

  return withWorkerLicenseLock(async () => {
    try {
      const db = assertFirestoreReady(deps.firestore);
      const existing = await getLicenseByKeyHashFresh(db, keyHash, nowMsFn());
      if (!existing) {
        return {
          success: false,
          httpStatus: 404,
          code: 'UNKNOWN_KEY',
          error: 'License key not found.',
        };
      }

      const txResult = await db.runTransaction(async (tx) => {
        const snap = await tx.get('licenses', existing.id);
        if (!snap.exists || !snap.data) {
          return { type: 'not_found' as const };
        }

        const txNowMs = nowMsFn();
        const current = normalizeLicenseRecordOnRead(snap.data, txNowMs);

        if (current.status === 'revoked') {
          return { type: 'revoked' as const };
        }

        if (current.status !== 'active' || !current.linkedDevice || !current.linkedDevice.deviceId) {
          return { type: 'unactivated' as const };
        }

        if (current.linkedDevice.deviceId !== cleanDeviceId) {
          return { type: 'mismatch' as const };
        }

        if (current.deviceFcmToken === cleanFcmToken) {
          return {
            type: 'unchanged' as const,
            record: current,
            updatedAt: current.deviceFcmTokenUpdatedAt || current.updatedAt,
          };
        }

        const nowIso = new Date(txNowMs).toISOString();
        const hadExistingToken = Boolean(current.deviceFcmToken);
        const updated: LicenseRecord = sanitizeRecordForStorage({
          ...current,
          deviceFcmToken: cleanFcmToken,
          deviceFcmTokenUpdatedAt: nowIso,
          updatedAt: nowIso,
        });

        tx.set('licenses', current.id, updated);
        return {
          type: 'saved' as const,
          record: updated,
          replaced: hadExistingToken,
          updatedAt: nowIso,
        };
      });

      if (txResult.type === 'not_found') {
        return {
          success: false,
          httpStatus: 404,
          code: 'UNKNOWN_KEY',
          error: 'License key not found.',
        };
      }

      if (txResult.type === 'revoked') {
        return {
          success: false,
          httpStatus: 403,
          code: 'LICENSE_REVOKED',
          error: 'This lifetime license has been revoked and cannot register an FCM token.',
        };
      }

      if (txResult.type === 'unactivated') {
        return {
          success: false,
          httpStatus: 403,
          code: 'LICENSE_UNACTIVATED',
          error: 'License must be actively bound to this device before registering an FCM token.',
        };
      }

      if (txResult.type === 'mismatch') {
        return {
          success: false,
          httpStatus: 403,
          code: 'DEVICE_MISMATCH',
          error: 'This license is bound to a different Android device.',
        };
      }

      if (txResult.type === 'unchanged') {
        return {
          success: true,
          httpStatus: 200,
          registered: true,
          replaced: false,
          updatedAt: txResult.updatedAt,
          code: 'FCM_TOKEN_REGISTERED',
        };
      }

      return {
        success: true,
        httpStatus: 200,
        registered: true,
        replaced: txResult.replaced,
        updatedAt: txResult.updatedAt,
        code: 'FCM_TOKEN_REGISTERED',
      };
    } catch (err) {
      if (err instanceof WorkerLicenseStorageError) {
        return {
          success: false,
          httpStatus: 503,
          code: 'STORAGE_UNAVAILABLE',
          error: err.message,
        };
      }
      return {
        success: false,
        httpStatus: 503,
        code: 'STORAGE_UNAVAILABLE',
        error: 'Persistent license storage (Cloud Firestore) failed while registering device FCM token.',
      };
    }
  });
}

export interface DeleteRevokedLicenseResult {
  success: boolean;
  status: number;
  deletedLicenseId?: string;
  maskedKey?: string;
  code?:
    | 'UNAUTHORIZED'
    | 'INVALID_LICENSE_ID'
    | 'LICENSE_NOT_FOUND'
    | 'LICENSE_NOT_REVOKED'
    | 'STORAGE_UNAVAILABLE';
  error?: string;
}

/**
 * Permanently deletes a single license record strictly when:
 * - Caller holds a verified admin session (`role === 'admin'`).
 * - License record exists and its authoritative status is strictly `'revoked'`.
 *
 * Financial records (`payment_orders`, `payment_claims`, `payment_webhook_events`,
 * and `payment_user_locks`) are NEVER deleted. If `payment_user_locks/{userSub}`
 * still points to this exact deleted license, non-destructive metadata is recorded
 * so the customer remains eligible to purchase a new Lifetime License.
 */
export async function deleteRevokedLicenseByAdmin(
  licenseId: string,
  admin: AdminUser,
  deps: Pick<AdminLicenseServiceDeps, 'firestore' | 'nowMsFn'>
): Promise<DeleteRevokedLicenseResult> {
  if (!admin || admin.role !== 'admin') {
    return {
      success: false,
      status: 401,
      code: 'UNAUTHORIZED',
      error: 'Unauthorized administrator session.',
    };
  }

  const cleanId = sanitizeText(licenseId, 100);
  if (!cleanId) {
    return {
      success: false,
      status: 400,
      code: 'INVALID_LICENSE_ID',
      error: 'License ID is required.',
    };
  }

  const nowMsFn = deps.nowMsFn ?? (() => Date.now());

  return withWorkerLicenseLock(async () => {
    try {
      const db = assertFirestoreReady(deps.firestore);

      const txResult = await db.runTransaction(async (tx) => {
        const snap = await tx.get('licenses', cleanId);
        if (!snap.exists || !snap.data) {
          return { type: 'not_found' as const };
        }

        const txNowMs = nowMsFn();
        const current = normalizeLicenseRecordOnRead(snap.data, txNowMs);

        if (current.status !== 'revoked') {
          return { type: 'not_revoked' as const, status: current.status };
        }

        // Firestore transactions require all reads before writes
        const lockUserSub =
          typeof current.userSub === 'string' && current.userSub.trim()
            ? current.userSub.trim()
            : '';
        const lockSnap = lockUserSub
          ? await tx.get('payment_user_locks', lockUserSub)
          : null;

        if (
          lockSnap &&
          lockSnap.exists &&
          lockSnap.data &&
          lockSnap.data.licenseId === current.id
        ) {
          tx.set('payment_user_locks', lockUserSub, {
            ...lockSnap.data,
            licenseDeletedAfterRevocation: true,
            licenseDeletedAt: new Date(txNowMs).toISOString(),
          });
        }

        if (typeof tx.delete === 'function') {
          tx.delete('licenses', current.id);
          return {
            type: 'deleted' as const,
            id: current.id,
            maskedKey: current.maskedKey,
            deferredDelete: false,
          };
        }

        return {
          type: 'deleted' as const,
          id: current.id,
          maskedKey: current.maskedKey,
          deferredDelete: true,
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

      if (txResult.type === 'not_revoked') {
        return {
          success: false,
          status: 409,
          code: 'LICENSE_NOT_REVOKED',
          error: `Only revoked licenses can be deleted. Current status is "${txResult.status}".`,
        };
      }

      if (txResult.deferredDelete) {
        await db.deleteDocumentById('licenses', txResult.id);
      }

      return {
        success: true,
        status: 200,
        deletedLicenseId: txResult.id,
        maskedKey: txResult.maskedKey,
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
          'Persistent license storage (Cloud Firestore) failed while deleting revoked license.',
      };
    }
  });
}
