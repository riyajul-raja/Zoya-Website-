/**
 * Cloudflare Worker Firestore Releases & APK Chunk storage service.
 *
 * Preserves `releases` and `apk_chunks` document schemas while optimizing reads/deletes
 * for Cloudflare Workers Free tier (50 subrequest limit) using `batchGetDocuments` waves
 * of 10 chunks and batched `commit` deletes instead of 55+ sequential HTTP subrequests.
 */

import { randomBase64Url, sha256Hex } from '../auth/crypto';
import { type WorkerFirestoreAdapter, extractWorkerBinaryBytes } from '../firestore/adapter';
import { formatBytes, isValidApkHeader } from './apkParser';

export const RELEASE_PUBLISH_LOCKS_COLLECTION = 'release_locks';
export const RELEASE_PUBLISH_LOCK_TTL_MS = 90 * 1000; // 90s atomic distributed lease

export const APK_CHUNK_SIZE = 524288; // 512 KB per chunk
export const CHUNK_BATCH_GET_SIZE = 10; // ~5 MB binary / ~7 MB JSON per batchGet wave (~6 subrequests for 55 chunks)
export const CHUNK_DELETE_COMMIT_SIZE = 400; // <= 500 writes per Firestore commit

export interface ReleaseMetadata {
  id: string;
  versionName: string;
  versionCode: number;
  applicationId: string;
  fileName: string;
  fileSize: number;
  fileSizeFormatted: string;
  sha256: string;
  storageKey: string;
  storagePath?: string;
  chunkCount?: number;
  binaryVerified?: boolean;
  downloadUrl: string;
  releaseDate: string;
  releaseNotes: string;
  minAndroidVersion: string;
  minSdkVersion?: number | null;
  targetSdkVersion?: number | null;
  targetAndroidVersion?: string | null;
  isPublished: boolean;
  publishedAt?: string;
  notificationSentAt?: string;
  notificationMessageId?: string;
  githubReleaseId?: number;
  githubAssetId?: number;
  githubTagName?: string;
  githubDownloadUrl?: string;
  storageBackend?: 'firestore_chunks' | 'github';
  createdAt: string;
  updatedAt: string;
}

export interface ReleaseManifest {
  applicationId: string;
  latestRelease: {
    versionName: string;
    versionCode: number;
    downloadUrl: string;
    sha256: string;
    fileSize: number;
    fileSizeFormatted: string;
    minAndroidVersion: string;
    minSdkVersion?: number | null;
    targetSdkVersion?: number | null;
    releaseDate: string;
    releaseNotes: string;
  };
  publishedAt: string;
}

export interface ChunkVerificationReport {
  verified: boolean;
  missingChunks: number[];
  corruptedChunks: number[];
  actualTotalSize: number;
  reason?: string;
  apkBytes?: Uint8Array;
}

export class WorkerReleaseStorageError extends Error {
  public readonly status = 503;
  public readonly code = 'STORAGE_UNAVAILABLE';

  constructor(message: string, public readonly cause?: unknown) {
    super(message);
    this.name = 'WorkerReleaseStorageError';
  }
}

function assertDbReady(firestore: WorkerFirestoreAdapter | null): WorkerFirestoreAdapter {
  if (!firestore) {
    throw new WorkerReleaseStorageError(
      'Persistent release storage (Cloud Firestore) is unavailable.'
    );
  }
  return firestore;
}

export function sanitizePublicReleaseForResponse(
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

export async function getAllReleases(
  firestore: WorkerFirestoreAdapter | null
): Promise<ReleaseMetadata[]> {
  const db = assertDbReady(firestore);
  const docs = await db.getCollectionDocs('releases');
  const releases: ReleaseMetadata[] = [];
  for (const docSnap of docs) {
    const data = docSnap.data as ReleaseMetadata;
    if (data && data.id) {
      releases.push(data);
    }
  }
  return releases;
}

export async function getPublishedReleases(
  firestore: WorkerFirestoreAdapter | null
): Promise<ReleaseMetadata[]> {
  const all = await getAllReleases(firestore);
  return all
    .filter((r) => r.isPublished)
    .sort((a, b) => Number(b.versionCode) - Number(a.versionCode));
}

export async function getLatestPublishedRelease(
  firestore: WorkerFirestoreAdapter | null
): Promise<ReleaseMetadata | null> {
  const published = await getPublishedReleases(firestore);
  return published.length > 0 ? published[0] : null;
}

export async function getReleaseById(
  firestore: WorkerFirestoreAdapter | null,
  id: string
): Promise<ReleaseMetadata | null> {
  if (!id) return null;
  const db = assertDbReady(firestore);
  const snap = await db.getDocumentById('releases', id);
  if (snap.exists && snap.data) {
    return snap.data as ReleaseMetadata;
  }
  return null;
}

export async function saveRelease(
  firestore: WorkerFirestoreAdapter | null,
  release: ReleaseMetadata,
  nowMs = Date.now()
): Promise<void> {
  const db = assertDbReady(firestore);
  const rawRelease: ReleaseMetadata = {
    ...release,
    updatedAt: new Date(nowMs).toISOString(),
  };

  const cleanRelease = Object.fromEntries(
    Object.entries(rawRelease).filter(([, v]) => v !== undefined)
  ) as unknown as ReleaseMetadata;

  await db.setDocumentById('releases', cleanRelease.id, cleanRelease);
}

export async function updateReleaseNotificationMetadata(
  firestore: WorkerFirestoreAdapter | null,
  releaseId: string,
  notificationSentAt: string,
  notificationMessageId?: string,
  nowMs = Date.now()
): Promise<void> {
  if (!releaseId || !notificationSentAt) return;
  const db = assertDbReady(firestore);
  const updatedAt = new Date(nowMs).toISOString();
  const patch: Record<string, any> = {
    notificationSentAt,
    updatedAt,
  };
  if (notificationMessageId !== undefined) {
    patch.notificationMessageId = notificationMessageId;
  }
  await db.setDocumentById('releases', releaseId, patch, { merge: true });
}

export async function updateReleaseGitHubMetadata(
  firestore: WorkerFirestoreAdapter | null,
  releaseId: string,
  meta: {
    githubReleaseId: number;
    githubAssetId?: number;
    githubTagName: string;
    githubDownloadUrl?: string;
    storageBackend?: 'firestore_chunks' | 'github';
  },
  nowMs = Date.now()
): Promise<void> {
  if (!releaseId) return;
  const db = assertDbReady(firestore);
  const patch: Record<string, any> = {
    githubReleaseId: meta.githubReleaseId,
    githubTagName: meta.githubTagName,
    updatedAt: new Date(nowMs).toISOString(),
  };
  if (typeof meta.githubAssetId === 'number' && meta.githubAssetId > 0) {
    patch.githubAssetId = meta.githubAssetId;
  }
  if (typeof meta.githubDownloadUrl === 'string' && meta.githubDownloadUrl.trim()) {
    patch.githubDownloadUrl = meta.githubDownloadUrl.trim();
  }
  if (meta.storageBackend) {
    patch.storageBackend = meta.storageBackend;
  }
  await db.setDocumentById('releases', releaseId, patch, { merge: true });
}

export class ReleaseMigrationConflictError extends Error {
  public readonly status: number;
  public readonly code: string;

  constructor(message: string, status = 409, code = 'MIGRATION_CONFLICT') {
    super(message);
    this.name = 'ReleaseMigrationConflictError';
    this.status = status;
    this.code = code;
  }
}

/**
 * Atomically attaches verified GitHub Releases asset metadata to an existing published
 * legacy release without altering its release ID, version, checksum, file size,
 * downloadUrl, releaseNotes, releaseDate, publishedAt, or createdAt.
 */
export async function migrateReleaseGitHubMetadata(
  firestore: WorkerFirestoreAdapter | null,
  releaseId: string,
  expected: {
    versionName: string;
    versionCode: number;
    fileSize: number;
    sha256: string;
  },
  meta: {
    githubReleaseId: number;
    githubAssetId: number;
    githubTagName: string;
    githubDownloadUrl: string;
  },
  nowMs = Date.now()
): Promise<ReleaseMetadata> {
  const db = assertDbReady(firestore);
  const nowIso = new Date(nowMs).toISOString();

  return db.runTransaction(async (tx) => {
    const snap = await tx.get('releases', releaseId);
    if (!snap.exists || !snap.data) {
      throw new ReleaseMigrationConflictError('Target release record not found.', 404, 'RELEASE_NOT_FOUND');
    }

    const existing = snap.data as ReleaseMetadata;
    if (!existing.isPublished) {
      throw new ReleaseMigrationConflictError(
        'Only published legacy releases can be migrated in place.',
        400,
        'RELEASE_NOT_PUBLISHED'
      );
    }

    const alreadyHasGitHub = Boolean(
      existing.storageBackend === 'github' &&
        ((typeof existing.githubDownloadUrl === 'string' &&
          existing.githubDownloadUrl.trim().startsWith('https://')) ||
          (typeof existing.githubAssetId === 'number' && existing.githubAssetId > 0))
    );
    if (alreadyHasGitHub) {
      throw new ReleaseMigrationConflictError(
        `Release ${releaseId} is already backed by GitHub Releases.`,
        409,
        'ALREADY_MIGRATED_TO_GITHUB'
      );
    }

    if (
      existing.versionName !== expected.versionName ||
      Number(existing.versionCode) !== expected.versionCode ||
      Number(existing.fileSize) !== expected.fileSize ||
      String(existing.sha256 || '').trim().toLowerCase() !== expected.sha256.trim().toLowerCase()
    ) {
      throw new ReleaseMigrationConflictError(
        'Existing release metadata changed during migration; aborting without modifying Firestore.',
        409,
        'MIGRATION_METADATA_MISMATCH'
      );
    }

    const patch: Record<string, any> = {
      storageBackend: 'github',
      githubReleaseId: meta.githubReleaseId,
      githubAssetId: meta.githubAssetId,
      githubTagName: meta.githubTagName,
      githubDownloadUrl: meta.githubDownloadUrl,
      binaryVerified: true,
      updatedAt: nowIso,
    };

    tx.set('releases', releaseId, patch, { merge: true });

    return {
      ...existing,
      ...patch,
    };
  });
}

export async function deleteStoredChunks(
  firestore: WorkerFirestoreAdapter | null,
  storageKey: string,
  totalChunks: number
): Promise<void> {
  if (!storageKey || totalChunks <= 0) return;
  const db = assertDbReady(firestore);

  try {
    if (db.client && typeof db.client.commit === 'function') {
      for (let start = 0; start < totalChunks; start += CHUNK_DELETE_COMMIT_SIZE) {
        const end = Math.min(start + CHUNK_DELETE_COMMIT_SIZE, totalChunks);
        const writes = [];
        for (let i = start; i < end; i++) {
          writes.push({
            type: 'delete' as const,
            collectionName: 'apk_chunks',
            docId: `${storageKey}_chunk_${i}`,
          });
        }
        await db.client.commit(writes);
      }
      return;
    }

    // Fallback for lightweight unit-test mocks without `db.client`
    for (let start = 0; start < totalChunks; start += CHUNK_BATCH_GET_SIZE) {
      const end = Math.min(start + CHUNK_BATCH_GET_SIZE, totalChunks);
      const promises: Promise<void>[] = [];
      for (let i = start; i < end; i++) {
        promises.push(db.deleteDocumentById('apk_chunks', `${storageKey}_chunk_${i}`));
      }
      await Promise.allSettled(promises);
    }
  } catch (err) {
    console.warn('Firestore apk_chunks cleanup notice:', err);
  }
}

export async function deleteRelease(
  firestore: WorkerFirestoreAdapter | null,
  id: string
): Promise<boolean> {
  if (!id) return false;
  const db = assertDbReady(firestore);

  const existingRecord = await getReleaseById(db, id);
  if (!existingRecord) return false;

  await db.deleteDocumentById('releases', id);

  if (existingRecord.storageKey && existingRecord.storageBackend !== 'github') {
    try {
      let totalChunks = existingRecord.chunkCount || 0;
      if (!totalChunks) {
        const chunk0 = await db.getDocumentById(
          'apk_chunks',
          `${existingRecord.storageKey}_chunk_0`
        );
        if (chunk0.exists && chunk0.data) {
          totalChunks = Number(chunk0.data.totalChunks) || 1;
        }
      }
      if (totalChunks > 0) {
        await deleteStoredChunks(db, existingRecord.storageKey, totalChunks);
      }
    } catch (err) {
      console.warn('Firestore apk_chunks cleanup notice:', err);
    }
  }

  return true;
}

export async function storeApkChunk(
  firestore: WorkerFirestoreAdapter | null,
  storageKey: string,
  index: number,
  totalChunks: number,
  chunkBytes: Uint8Array,
  expectedSize?: number,
  expectedChunkSha256?: string,
  nowMs = Date.now()
): Promise<void> {
  const db = assertDbReady(firestore);

  if (!storageKey) {
    throw new Error('storageKey is required for chunk storage.');
  }
  if (
    !Number.isInteger(index) ||
    index < 0 ||
    !Number.isInteger(totalChunks) ||
    totalChunks <= 0 ||
    index >= totalChunks
  ) {
    throw new Error(`Invalid chunk coordinates: index=${index}, totalChunks=${totalChunks}.`);
  }
  if (!chunkBytes || chunkBytes.byteLength === 0) {
    throw new Error(`Chunk ${index + 1}/${totalChunks} is empty.`);
  }
  if (chunkBytes.byteLength > APK_CHUNK_SIZE) {
    throw new Error(
      `Chunk ${index + 1}/${totalChunks} size (${chunkBytes.byteLength} bytes) exceeds the 512 KB (${APK_CHUNK_SIZE} bytes) chunk architecture limit.`
    );
  }
  if (index < totalChunks - 1 && chunkBytes.byteLength !== APK_CHUNK_SIZE) {
    throw new Error(
      `Non-final chunk ${index + 1}/${totalChunks} must be exactly ${APK_CHUNK_SIZE} bytes (received ${chunkBytes.byteLength} bytes).`
    );
  }
  if (typeof expectedSize === 'number' && Number.isFinite(expectedSize) && expectedSize > 0) {
    if (chunkBytes.byteLength !== expectedSize) {
      throw new Error(
        `Chunk ${index + 1}/${totalChunks} truncated in transit: expected ${expectedSize} bytes, received ${chunkBytes.byteLength} bytes.`
      );
    }
  }

  const sliceCopy = new Uint8Array(chunkBytes.byteLength);
  sliceCopy.set(chunkBytes);
  const actualSha256 = await sha256Hex(sliceCopy);

  if (expectedChunkSha256) {
    if (actualSha256 !== expectedChunkSha256.trim().toLowerCase()) {
      throw new Error(
        `Chunk ${index + 1}/${totalChunks} SHA-256 mismatch: data corrupted in transit.`
      );
    }
  }
  if (index === 0 && !isValidApkHeader(sliceCopy)) {
    throw new Error(
      'Invalid APK file: Header does not match Android Package / ZIP format (magic bytes PK\\x03\\x04).'
    );
  }

  await db.setDocumentById('apk_chunks', `${storageKey}_chunk_${index}`, {
    storageKey,
    index,
    totalChunks,
    size: sliceCopy.byteLength,
    sha256: actualSha256,
    data: sliceCopy,
    createdAt: new Date(nowMs).toISOString(),
  });
}

export async function storeApkBuffer(
  firestore: WorkerFirestoreAdapter | null,
  apkBytes: Uint8Array,
  originalFilename: string,
  nowMs = Date.now()
): Promise<{
  storageKey: string;
  storagePath: string;
  chunkCount: number;
  fileSize: number;
  fileSizeFormatted: string;
  sha256: string;
}> {
  const db = assertDbReady(firestore);

  if (!isValidApkHeader(apkBytes)) {
    throw new Error(
      'Invalid APK file: Header does not match Android Package / ZIP format (magic bytes PK\\x03\\x04).'
    );
  }

  const sha256 = await sha256Hex(apkBytes);
  const fileSize = apkBytes.byteLength;
  const fileSizeFormatted = formatBytes(fileSize);

  const rawBase = originalFilename.split(/[/\\]/).pop() || 'zoya-assistant.apk';
  const safeBase = rawBase.replace(/[^a-zA-Z0-9._-]/g, '_');
  const storageKey = `${nowMs}-${safeBase}`;
  const storagePath = `apk_chunks/${storageKey}`;
  const totalChunks = Math.ceil(apkBytes.byteLength / APK_CHUNK_SIZE);

  for (let i = 0; i < totalChunks; i += 3) {
    const batchPromises: Promise<void>[] = [];
    for (let j = i; j < Math.min(i + 3, totalChunks); j++) {
      const slice = apkBytes.subarray(
        j * APK_CHUNK_SIZE,
        Math.min((j + 1) * APK_CHUNK_SIZE, apkBytes.byteLength)
      );
      batchPromises.push(
        storeApkChunk(db, storageKey, j, totalChunks, slice, undefined, undefined, nowMs)
      );
    }
    await Promise.all(batchPromises);
  }

  return {
    storageKey,
    storagePath,
    chunkCount: totalChunks,
    fileSize,
    fileSizeFormatted,
    sha256,
  };
}

/**
 * Inspects stored chunks in Firestore using `batchGetDocuments` waves of 10
 * (only ~6 subrequests for a 55-chunk APK, keeping within Cloudflare Free tier limits).
 */
export async function getUploadedChunkIndices(
  firestore: WorkerFirestoreAdapter | null,
  storageKey: string,
  totalChunks: number
): Promise<number[]> {
  if (!storageKey || !Number.isInteger(totalChunks) || totalChunks <= 0) {
    return [];
  }
  const db = assertDbReady(firestore);
  const uploaded: number[] = [];

  for (let batchStart = 0; batchStart < totalChunks; batchStart += CHUNK_BATCH_GET_SIZE) {
    const batchEnd = Math.min(batchStart + CHUNK_BATCH_GET_SIZE, totalChunks);
    const refs = [];
    for (let idx = batchStart; idx < batchEnd; idx++) {
      refs.push({ collectionName: 'apk_chunks', docId: `${storageKey}_chunk_${idx}` });
    }

    const snaps = await db.batchGetDocuments(refs);
    for (let k = 0; k < snaps.length; k++) {
      const idx = batchStart + k;
      const snap = snaps[k];
      if (!snap || !snap.exists || !snap.data) continue;
      if (typeof snap.data.totalChunks === 'number' && Number(snap.data.totalChunks) !== totalChunks) {
        continue;
      }
      if (typeof snap.data.index === 'number' && Number(snap.data.index) !== idx) {
        continue;
      }
      if (typeof snap.data.storageKey === 'string' && snap.data.storageKey !== storageKey) {
        continue;
      }

      const bytes = extractWorkerBinaryBytes(snap.data.data);
      if (!bytes || bytes.byteLength === 0 || bytes.byteLength > APK_CHUNK_SIZE) continue;
      if (idx < totalChunks - 1 && bytes.byteLength !== APK_CHUNK_SIZE) continue;
      if (typeof snap.data.size === 'number' && Number(snap.data.size) !== bytes.byteLength) continue;
      if (idx === 0 && !isValidApkHeader(bytes)) continue;

      uploaded.push(idx);
    }
  }

  return uploaded;
}

/**
 * Verifies every chunk (0..totalChunks-1) in controlled `batchGetDocuments` waves of 10
 * and reassembles into a single contiguous `Uint8Array`, clearing intermediate chunk references
 * during copy to minimize Worker memory pressure.
 */
export async function verifyAndAssembleStoredChunks(
  firestore: WorkerFirestoreAdapter | null,
  storageKey: string,
  totalChunks: number,
  expectedFileSize?: number
): Promise<ChunkVerificationReport> {
  if (!storageKey || !Number.isInteger(totalChunks) || totalChunks <= 0) {
    return {
      verified: false,
      missingChunks: [],
      corruptedChunks: [],
      actualTotalSize: 0,
      reason: 'Invalid storageKey or totalChunks parameter.',
    };
  }

  const db = assertDbReady(firestore);
  const missingChunks: number[] = [];
  const corruptedChunks: number[] = [];
  const chunkSlices: Array<Uint8Array | undefined> = new Array(totalChunks);
  let actualTotalSize = 0;

  try {
    for (let batchStart = 0; batchStart < totalChunks; batchStart += CHUNK_BATCH_GET_SIZE) {
      const batchEnd = Math.min(batchStart + CHUNK_BATCH_GET_SIZE, totalChunks);
      const refs = [];
      for (let idx = batchStart; idx < batchEnd; idx++) {
        refs.push({ collectionName: 'apk_chunks', docId: `${storageKey}_chunk_${idx}` });
      }

      const snaps = await db.batchGetDocuments(refs);

      for (let k = 0; k < snaps.length; k++) {
        const idx = batchStart + k;
        const snap = snaps[k];

        if (!snap || !snap.exists || !snap.data) {
          missingChunks.push(idx);
          continue;
        }
        if (
          (snap.data.totalChunks !== undefined && Number(snap.data.totalChunks) !== totalChunks) ||
          (snap.data.index !== undefined && Number(snap.data.index) !== idx) ||
          (typeof snap.data.storageKey === 'string' && snap.data.storageKey !== storageKey)
        ) {
          corruptedChunks.push(idx);
          continue;
        }

        const bytes = extractWorkerBinaryBytes(snap.data.data);
        if (!bytes || bytes.byteLength === 0 || bytes.byteLength > APK_CHUNK_SIZE) {
          corruptedChunks.push(idx);
          continue;
        }
        if (idx < totalChunks - 1 && bytes.byteLength !== APK_CHUNK_SIZE) {
          corruptedChunks.push(idx);
          continue;
        }
        if (snap.data.size !== undefined && Number(snap.data.size) !== bytes.byteLength) {
          corruptedChunks.push(idx);
          continue;
        }
        if (typeof snap.data.sha256 === 'string' && snap.data.sha256.length === 64) {
          const actualChunkSha = await sha256Hex(bytes);
          if (actualChunkSha !== snap.data.sha256.toLowerCase()) {
            corruptedChunks.push(idx);
            continue;
          }
        }
        if (idx === 0 && !isValidApkHeader(bytes)) {
          corruptedChunks.push(idx);
          continue;
        }

        chunkSlices[idx] = bytes;
        actualTotalSize += bytes.byteLength;
      }
    }

    if (missingChunks.length > 0 || corruptedChunks.length > 0) {
      const details: string[] = [];
      if (missingChunks.length > 0) {
        details.push(
          `missing chunk indices [${missingChunks.slice(0, 10).join(', ')}${missingChunks.length > 10 ? '...' : ''}]`
        );
      }
      if (corruptedChunks.length > 0) {
        details.push(
          `corrupted chunk indices [${corruptedChunks.slice(0, 10).join(', ')}${corruptedChunks.length > 10 ? '...' : ''}]`
        );
      }
      return {
        verified: false,
        missingChunks,
        corruptedChunks,
        actualTotalSize,
        reason: `APK chunk verification failed (${details.join('; ')}).`,
      };
    }

    if (
      typeof expectedFileSize === 'number' &&
      expectedFileSize > 0 &&
      actualTotalSize !== expectedFileSize
    ) {
      return {
        verified: false,
        missingChunks: [],
        corruptedChunks: [],
        actualTotalSize,
        reason: `Assembled APK size (${actualTotalSize} bytes) does not match expected file size (${expectedFileSize} bytes).`,
      };
    }

    const fullBuffer = new Uint8Array(actualTotalSize);
    let writeOffset = 0;
    for (let i = 0; i < totalChunks; i++) {
      const slice = chunkSlices[i]!;
      fullBuffer.set(slice, writeOffset);
      writeOffset += slice.byteLength;
      chunkSlices[i] = undefined;
    }

    if (!isValidApkHeader(fullBuffer)) {
      return {
        verified: false,
        missingChunks: [],
        corruptedChunks: [0],
        actualTotalSize,
        reason: 'Reassembled APK header does not match Android Package / ZIP format.',
      };
    }

    return {
      verified: true,
      missingChunks: [],
      corruptedChunks: [],
      actualTotalSize,
      apkBytes: fullBuffer,
    };
  } catch (err) {
    return {
      verified: false,
      missingChunks,
      corruptedChunks,
      actualTotalSize,
      reason:
        err instanceof Error
          ? err.message
          : 'Unexpected Firestore error while verifying APK chunks.',
    };
  }
}

export async function getApkBuffer(
  firestore: WorkerFirestoreAdapter | null,
  storageKey: string,
  _storagePath?: string,
  chunkCount?: number
): Promise<Uint8Array | null> {
  if (!storageKey) return null;
  const db = assertDbReady(firestore);

  try {
    let total = chunkCount && chunkCount > 0 ? chunkCount : 0;
    if (!total) {
      const snap0 = await db.getDocumentById('apk_chunks', `${storageKey}_chunk_0`);
      if (snap0.exists && snap0.data) {
        total = Number(snap0.data.totalChunks) || 1;
      }
    }

    if (total > 0) {
      const report = await verifyAndAssembleStoredChunks(db, storageKey, total);
      if (report.verified && report.apkBytes) {
        return report.apkBytes;
      }
    }
  } catch (err) {
    console.error(`Firestore apk_chunks download error for ${storageKey}:`, err);
  }

  return null;
}

export async function hasApkBinary(
  firestore: WorkerFirestoreAdapter | null,
  release: ReleaseMetadata | null | undefined
): Promise<boolean> {
  if (!release || !release.storageKey) return false;
  try {
    const db = assertDbReady(firestore);
    const chunk0Snap = await db.getDocumentById('apk_chunks', `${release.storageKey}_chunk_0`);
    if (chunk0Snap.exists && chunk0Snap.data) {
      const bytes = extractWorkerBinaryBytes(chunk0Snap.data.data);
      if (bytes && isValidApkHeader(bytes)) {
        return true;
      }
    }
  } catch {
    // Ignore storage lookup errors
  }
  return false;
}

export async function resolveReleaseBinaryVerified(
  firestore: WorkerFirestoreAdapter | null,
  release: ReleaseMetadata | null | undefined
): Promise<boolean> {
  if (!release || typeof release !== 'object') {
    return false;
  }
  if (typeof release.storageKey !== 'string' || !release.storageKey.trim()) {
    return false;
  }
  if (release.binaryVerified === false) {
    return false;
  }

  const hasValidMetadata =
    typeof release.id === 'string' &&
    release.id.trim().length > 0 &&
    typeof release.versionName === 'string' &&
    release.versionName.trim().length > 0 &&
    typeof release.versionCode === 'number' &&
    Number.isInteger(release.versionCode) &&
    release.versionCode > 0 &&
    typeof release.fileSize === 'number' &&
    release.fileSize > 0 &&
    typeof release.downloadUrl === 'string' &&
    release.downloadUrl.trim().length > 0;

  if (release.binaryVerified === true && hasValidMetadata) {
    return true;
  }

  if (
    (typeof release.githubDownloadUrl === 'string' && release.githubDownloadUrl.startsWith('https://')) ||
    (typeof release.githubAssetId === 'number' && Number.isInteger(release.githubAssetId) && release.githubAssetId > 0)
  ) {
    return hasValidMetadata;
  }

  return hasApkBinary(firestore, release);
}

/**
 * Firestore-backed atomic distributed lock for release publishing.
 * Replaces isolate-local in-memory Sets so concurrent publish requests across multiple
 * Cloudflare Worker isolates cannot race or duplicate GitHub/FCM actions.
 */
export async function acquireReleasePublishLock(
  firestore: WorkerFirestoreAdapter | null,
  draftId: string,
  ownerEmail: string,
  nowMs = Date.now(),
  ttlMs = RELEASE_PUBLISH_LOCK_TTL_MS
): Promise<{ acquired: boolean; lockToken: string | null; holderEmail?: string }> {
  const db = assertDbReady(firestore);
  const lockToken = `publock_${randomBase64Url(16)}`;
  const expiresAtMs = nowMs + ttlMs;

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(RELEASE_PUBLISH_LOCKS_COLLECTION, draftId);
    if (snap.exists && snap.data) {
      const existingExpiresAt = Number(snap.data.expiresAtMs || 0);
      if (Number.isFinite(existingExpiresAt) && existingExpiresAt > nowMs) {
        return {
          acquired: false,
          lockToken: null,
          holderEmail: typeof snap.data.ownerEmail === 'string' ? snap.data.ownerEmail : undefined,
        };
      }
    }

    tx.set(RELEASE_PUBLISH_LOCKS_COLLECTION, draftId, {
      draftId,
      lockToken,
      ownerEmail: ownerEmail.trim().toLowerCase(),
      acquiredAt: new Date(nowMs).toISOString(),
      expiresAtMs,
    });

    return {
      acquired: true,
      lockToken,
    };
  });
}

export async function releaseReleasePublishLock(
  firestore: WorkerFirestoreAdapter | null,
  draftId: string,
  lockToken: string | null
): Promise<void> {
  if (!firestore || !draftId || !lockToken) return;
  try {
    await firestore.runTransaction(async (tx) => {
      const snap = await tx.get(RELEASE_PUBLISH_LOCKS_COLLECTION, draftId);
      if (!snap.exists || !snap.data) return;
      if (snap.data.lockToken === lockToken) {
        tx.delete?.(RELEASE_PUBLISH_LOCKS_COLLECTION, draftId);
      }
    });
  } catch (err) {
    console.warn(`Publish lock release notice for ${draftId}:`, err);
  }
}
