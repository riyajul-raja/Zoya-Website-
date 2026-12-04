import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  serverGetCollectionDocs,
  serverGetDocumentById,
  serverSetDocumentById,
  serverDeleteDocumentById,
  extractBinaryBuffer,
} from './firebase';

// 512 KB per chunk — safely under Firestore's 1 MiB document limit and Vercel's 4.5 MB request limit
export const APK_CHUNK_SIZE = 524288;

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

// Detect serverless environment (Vercel, AWS Lambda)
const IS_SERVERLESS = Boolean(
  process.env.VERCEL ||
  process.env.AWS_LAMBDA_FUNCTION_NAME ||
  process.env.LAMBDA_TASK_ROOT
);

function getStoragePaths() {
  if (IS_SERVERLESS) {
    const tmpData = path.join('/tmp', 'zoya-data');
    return {
      dataDir: tmpData,
      releasesFile: path.join(tmpData, 'releases.json'),
      apksDir: path.join(tmpData, 'apks'),
    };
  }

  // Local development
  const localData = path.resolve(process.cwd(), '.data');
  return {
    dataDir: localData,
    releasesFile: path.join(localData, 'releases.json'),
    apksDir: path.join(localData, 'apks'),
  };
}

function ensureDataDirs() {
  const { dataDir, apksDir } = getStoragePaths();
  try {
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }
    if (!fs.existsSync(apksDir)) {
      fs.mkdirSync(apksDir, { recursive: true });
    }
  } catch (err) {
    console.warn('Storage directory initialization notice:', err);
  }
}

export function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

export function isValidApkHeader(buffer: Buffer | Uint8Array): boolean {
  return (
    buffer.length >= 4 &&
    buffer[0] === 0x50 &&
    buffer[1] === 0x4b &&
    buffer[2] === 0x03 &&
    buffer[3] === 0x04
  );
}

// ----------------------------------------------------
// PERSISTENT FIRESTORE METADATA OPERATIONS
// ----------------------------------------------------

const RELEASES_CACHE_TTL_MS = 60_000;
let releasesCache: { data: ReleaseMetadata[]; cachedAt: number } | null = null;

function logStorageNotice(context: string, err: unknown): void {
  const errMessage = String((err as any)?.message || err);
  if (errMessage.includes('FIREBASE_SERVICE_ACCOUNT_JSON is required')) {
    return;
  }
  const isQuota =
    (err as any)?.code === 'resource-exhausted' ||
    errMessage.includes('Quota limit exceeded');
  if (isQuota) {
    console.warn(`${context}: Daily free tier read/write quota limit reached. Using local/cached fallback.`);
  } else {
    console.warn(`${context}:`, err);
  }
}

export function clearReleasesInMemoryCache(): void {
  releasesCache = null;
}

export async function getAllReleases(): Promise<ReleaseMetadata[]> {
  if (releasesCache && Date.now() - releasesCache.cachedAt < RELEASES_CACHE_TTL_MS) {
    return releasesCache.data;
  }

  try {
    const docs = await serverGetCollectionDocs('releases');
    const releases: ReleaseMetadata[] = [];
    for (const docSnap of docs) {
      const data = docSnap.data as ReleaseMetadata;
      if (data && data.id) {
        releases.push(data);
      }
    }
    if (releases.length > 0) {
      releasesCache = { data: releases, cachedAt: Date.now() };
      return releases;
    }
  } catch (err) {
    logStorageNotice('Firestore read notice, checking local backup', err);
  }

  ensureDataDirs();
  const { releasesFile } = getStoragePaths();
  if (fs.existsSync(releasesFile)) {
    try {
      const raw = fs.readFileSync(releasesFile, 'utf-8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        releasesCache = { data: parsed, cachedAt: Date.now() };
        return parsed;
      }
    } catch {
      // Ignore
    }
  }
  return releasesCache ? releasesCache.data : [];
}

export async function getPublishedReleases(): Promise<ReleaseMetadata[]> {
  const all = await getAllReleases();
  return all
    .filter((r) => r.isPublished)
    .sort((a, b) => b.versionCode - a.versionCode);
}

export async function getLatestPublishedRelease(): Promise<ReleaseMetadata | null> {
  const published = await getPublishedReleases();
  return published.length > 0 ? published[0] : null;
}

export async function getReleaseById(id: string): Promise<ReleaseMetadata | null> {
  if (!id) return null;
  try {
    const docSnap = await serverGetDocumentById('releases', id);
    if (docSnap.exists && docSnap.data) {
      return docSnap.data as ReleaseMetadata;
    }
  } catch (err) {
    logStorageNotice('Firestore getDoc notice, falling back to getAllReleases', err);
  }
  const all = await getAllReleases();
  return all.find((r) => r.id === id) || null;
}

export async function saveRelease(release: ReleaseMetadata): Promise<void> {
  clearReleasesInMemoryCache();
  const rawRelease: ReleaseMetadata = {
    ...release,
    updatedAt: new Date().toISOString(),
  };

  // Strip any undefined fields so Firestore setDoc never rejects the document
  const updatedRelease = Object.fromEntries(
    Object.entries(rawRelease).filter(([, v]) => v !== undefined)
  ) as unknown as ReleaseMetadata;

  // 1. Persist permanently to Cloud Firestore
  await serverSetDocumentById('releases', updatedRelease.id, updatedRelease);

  // 2. Also save to local storage file as backup
  try {
    ensureDataDirs();
    const { releasesFile } = getStoragePaths();
    const all = await getAllReleases();
    const index = all.findIndex((r) => r.id === updatedRelease.id);
    if (index >= 0) {
      all[index] = updatedRelease;
    } else {
      all.push(updatedRelease);
    }
    fs.writeFileSync(releasesFile, JSON.stringify(all, null, 2), 'utf-8');
  } catch (err) {
    console.warn('Local releases backup write notice:', err);
  }
}

export async function deleteStoredChunks(storageKey: string, totalChunks: number): Promise<void> {
  if (!storageKey || totalChunks <= 0) return;
  try {
    const delPromises: Promise<void>[] = [];
    for (let i = 0; i < totalChunks; i++) {
      delPromises.push(serverDeleteDocumentById('apk_chunks', `${storageKey}_chunk_${i}`));
    }
    await Promise.allSettled(delPromises);
  } catch (err) {
    console.warn('Firestore apk_chunks cleanup notice:', err);
  }
}

export async function deleteRelease(id: string): Promise<boolean> {
  if (!id) return false;
  clearReleasesInMemoryCache();

  const existingRecord = await getReleaseById(id);
  if (!existingRecord) return false;

  // 1. Delete permanently from Cloud Firestore releases collection
  try {
    await serverDeleteDocumentById('releases', id);
  } catch (err) {
    console.error('Firestore deleteRelease error:', err);
  }

  // 2. Delete binary chunks from Cloud Firestore apk_chunks collection
  if (existingRecord.storageKey) {
    try {
      let totalChunks = existingRecord.chunkCount || 0;
      if (!totalChunks) {
        const chunk0 = await serverGetDocumentById('apk_chunks', `${existingRecord.storageKey}_chunk_0`);
        if (chunk0.exists && chunk0.data) {
          totalChunks = Number(chunk0.data.totalChunks) || 1;
        }
      }
      if (totalChunks > 0) {
        const delPromises: Promise<void>[] = [];
        for (let i = 0; i < totalChunks; i++) {
          delPromises.push(
            serverDeleteDocumentById('apk_chunks', `${existingRecord.storageKey}_chunk_${i}`)
          );
        }
        await Promise.allSettled(delPromises);
      }
    } catch (err) {
      console.warn('Firestore apk_chunks cleanup notice:', err);
    }
  }

  // 4. Remove physical local file cache if present
  ensureDataDirs();
  const { apksDir, releasesFile } = getStoragePaths();
  if (existingRecord.storageKey) {
    const filePath = path.join(apksDir, existingRecord.storageKey);
    if (fs.existsSync(filePath)) {
      try {
        fs.unlinkSync(filePath);
      } catch (e) {
        console.warn('Could not delete local APK file:', e);
      }
    }
  }

  // 5. Update local backup file
  try {
    const all = await getAllReleases();
    const filtered = all.filter((r) => r.id !== id);
    fs.writeFileSync(releasesFile, JSON.stringify(filtered, null, 2), 'utf-8');
  } catch (err) {
    console.warn('Local releases backup update notice:', err);
  }

  return true;
}

// ----------------------------------------------------
// PERSISTENT APK BINARY CHUNK OPERATIONS (FIRESTORE + STORAGE)
// ----------------------------------------------------

// Number of Firestore chunk reads to execute concurrently during finalize/reassembly
const CHUNK_READ_BATCH_SIZE = 10;

export interface ChunkVerificationReport {
  verified: boolean;
  missingChunks: number[];
  corruptedChunks: number[];
  actualTotalSize: number;
  reason?: string;
  apkBuffer?: Buffer;
}

/**
 * Stores a single binary chunk (<= 512 KB) in Cloud Firestore `apk_chunks`.
 */
export async function storeApkChunk(
  storageKey: string,
  index: number,
  totalChunks: number,
  chunkBuffer: Buffer,
  expectedSize?: number,
  expectedChunkSha256?: string
): Promise<void> {
  if (!storageKey) {
    throw new Error('storageKey is required for chunk storage.');
  }
  if (!Number.isInteger(index) || index < 0 || !Number.isInteger(totalChunks) || totalChunks <= 0 || index >= totalChunks) {
    throw new Error(`Invalid chunk coordinates: index=${index}, totalChunks=${totalChunks}.`);
  }
  if (!chunkBuffer || chunkBuffer.length === 0) {
    throw new Error(`Chunk ${index + 1}/${totalChunks} is empty.`);
  }
  if (chunkBuffer.length > APK_CHUNK_SIZE) {
    throw new Error(
      `Chunk ${index + 1}/${totalChunks} size (${chunkBuffer.length} bytes) exceeds the 512 KB (${APK_CHUNK_SIZE} bytes) chunk architecture limit.`
    );
  }
  if (index < totalChunks - 1 && chunkBuffer.length !== APK_CHUNK_SIZE) {
    throw new Error(
      `Non-final chunk ${index + 1}/${totalChunks} must be exactly ${APK_CHUNK_SIZE} bytes (received ${chunkBuffer.length} bytes).`
    );
  }
  if (typeof expectedSize === 'number' && Number.isFinite(expectedSize) && expectedSize > 0) {
    if (chunkBuffer.length !== expectedSize) {
      throw new Error(
        `Chunk ${index + 1}/${totalChunks} truncated in transit: expected ${expectedSize} bytes, received ${chunkBuffer.length} bytes.`
      );
    }
  }
  if (expectedChunkSha256) {
    const actualSha256 = crypto.createHash('sha256').update(chunkBuffer).digest('hex').toLowerCase();
    if (actualSha256 !== expectedChunkSha256.trim().toLowerCase()) {
      throw new Error(
        `Chunk ${index + 1}/${totalChunks} SHA-256 mismatch: data corrupted in transit.`
      );
    }
  }
  if (index === 0 && !isValidApkHeader(chunkBuffer)) {
    throw new Error('Invalid APK file: Header does not match Android Package / ZIP format (magic bytes PK\\x03\\x04).');
  }

  const binarySlice = Buffer.from(chunkBuffer.buffer, chunkBuffer.byteOffset, chunkBuffer.byteLength);
  const chunkSha256 = crypto.createHash('sha256').update(binarySlice).digest('hex');

  await serverSetDocumentById('apk_chunks', `${storageKey}_chunk_${index}`, {
    storageKey,
    index,
    totalChunks,
    size: binarySlice.length,
    sha256: chunkSha256,
    data: binarySlice,
    createdAt: new Date().toISOString(),
  });
}

/**
 * Queries which chunk indices (0..totalChunks-1) are already stored and valid in Cloud Firestore.
 * Used to safely resume interrupted uploads without re-uploading completed chunks.
 */
export async function getUploadedChunkIndices(
  storageKey: string,
  totalChunks: number
): Promise<number[]> {
  if (!storageKey || !Number.isInteger(totalChunks) || totalChunks <= 0) {
    return [];
  }
  const uploaded: number[] = [];
  for (let batchStart = 0; batchStart < totalChunks; batchStart += CHUNK_READ_BATCH_SIZE) {
    const batchEnd = Math.min(batchStart + CHUNK_READ_BATCH_SIZE, totalChunks);
    const indices = Array.from({ length: batchEnd - batchStart }, (_, i) => batchStart + i);
    const snaps = await Promise.all(
      indices.map((idx) => serverGetDocumentById('apk_chunks', `${storageKey}_chunk_${idx}`))
    );
    for (let k = 0; k < snaps.length; k++) {
      const idx = indices[k];
      const snap = snaps[k];
      if (!snap.exists || !snap.data) continue;
      if (typeof snap.data.totalChunks === 'number' && snap.data.totalChunks !== totalChunks) continue;
      if (typeof snap.data.index === 'number' && snap.data.index !== idx) continue;
      if (typeof snap.data.storageKey === 'string' && snap.data.storageKey !== storageKey) continue;
      const buf = extractBinaryBuffer(snap.data.data);
      if (!buf || buf.length === 0 || buf.length > APK_CHUNK_SIZE) continue;
      if (idx < totalChunks - 1 && buf.length !== APK_CHUNK_SIZE) continue;
      if (typeof snap.data.size === 'number' && snap.data.size !== buf.length) continue;
      if (idx === 0 && !isValidApkHeader(buf)) continue;
      uploaded.push(idx);
    }
  }
  return uploaded;
}

/**
 * Verifies every chunk (0..totalChunks-1) in controlled batches and reassembles the full APK buffer.
 * Ensures no missing, out-of-order, or truncated chunks can pass finalize.
 */
export async function verifyAndAssembleStoredChunks(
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

  const missingChunks: number[] = [];
  const corruptedChunks: number[] = [];
  const chunkBuffers: Buffer[] = new Array(totalChunks);
  let actualTotalSize = 0;

  try {
    for (let batchStart = 0; batchStart < totalChunks; batchStart += CHUNK_READ_BATCH_SIZE) {
      const batchEnd = Math.min(batchStart + CHUNK_READ_BATCH_SIZE, totalChunks);
      const indices = Array.from({ length: batchEnd - batchStart }, (_, i) => batchStart + i);
      const snaps = await Promise.all(
        indices.map((idx) => serverGetDocumentById('apk_chunks', `${storageKey}_chunk_${idx}`))
      );

      for (let k = 0; k < snaps.length; k++) {
        const idx = indices[k];
        const snap = snaps[k];
        if (!snap.exists || !snap.data) {
          missingChunks.push(idx);
          continue;
        }
        if (
          (typeof snap.data.totalChunks === 'number' && snap.data.totalChunks !== totalChunks) ||
          (typeof snap.data.index === 'number' && snap.data.index !== idx) ||
          (typeof snap.data.storageKey === 'string' && snap.data.storageKey !== storageKey)
        ) {
          corruptedChunks.push(idx);
          continue;
        }
        const buf = extractBinaryBuffer(snap.data.data);
        if (!buf || buf.length === 0 || buf.length > APK_CHUNK_SIZE) {
          corruptedChunks.push(idx);
          continue;
        }
        if (idx < totalChunks - 1 && buf.length !== APK_CHUNK_SIZE) {
          corruptedChunks.push(idx);
          continue;
        }
        if (typeof snap.data.size === 'number' && snap.data.size !== buf.length) {
          corruptedChunks.push(idx);
          continue;
        }
        if (typeof snap.data.sha256 === 'string' && snap.data.sha256.length === 64) {
          const actualChunkSha = crypto.createHash('sha256').update(buf).digest('hex').toLowerCase();
          if (actualChunkSha !== snap.data.sha256.toLowerCase()) {
            corruptedChunks.push(idx);
            continue;
          }
        }
        if (idx === 0 && !isValidApkHeader(buf)) {
          corruptedChunks.push(idx);
          continue;
        }
        chunkBuffers[idx] = buf;
        actualTotalSize += buf.length;
      }
    }

    if (missingChunks.length > 0 || corruptedChunks.length > 0) {
      const details: string[] = [];
      if (missingChunks.length > 0) {
        details.push(`missing chunk indices [${missingChunks.slice(0, 10).join(', ')}${missingChunks.length > 10 ? '...' : ''}]`);
      }
      if (corruptedChunks.length > 0) {
        details.push(`corrupted chunk indices [${corruptedChunks.slice(0, 10).join(', ')}${corruptedChunks.length > 10 ? '...' : ''}]`);
      }
      return {
        verified: false,
        missingChunks,
        corruptedChunks,
        actualTotalSize,
        reason: `APK chunk verification failed (${details.join('; ')}).`,
      };
    }

    if (typeof expectedFileSize === 'number' && expectedFileSize > 0 && actualTotalSize !== expectedFileSize) {
      return {
        verified: false,
        missingChunks: [],
        corruptedChunks: [],
        actualTotalSize,
        reason: `Assembled APK size (${actualTotalSize} bytes) does not match expected file size (${expectedFileSize} bytes).`,
      };
    }

    const fullBuffer = Buffer.concat(chunkBuffers, actualTotalSize);
    if (!isValidApkHeader(fullBuffer)) {
      return {
        verified: false,
        missingChunks: [],
        corruptedChunks: [0],
        actualTotalSize,
        reason: 'Reassembled APK header does not match Android Package / ZIP format.',
      };
    }

    // Cache locally for current process/invocation
    try {
      ensureDataDirs();
      const { apksDir } = getStoragePaths();
      const localPath = path.join(apksDir, storageKey);
      fs.writeFileSync(localPath, fullBuffer);
    } catch {
      // Ignore local cache write notice on read-only/ephemeral FS
    }

    return {
      verified: true,
      missingChunks: [],
      corruptedChunks: [],
      actualTotalSize,
      apkBuffer: fullBuffer,
    };
  } catch (err) {
    console.error('Error verifying and assembling stored APK chunks:', err);
    return {
      verified: false,
      missingChunks,
      corruptedChunks,
      actualTotalSize,
      reason: err instanceof Error ? err.message : 'Unexpected Firestore error while verifying APK chunks.',
    };
  }
}

/**
 * Verifies that all expected chunks (0..totalChunks-1) exist and are intact in Cloud Firestore.
 */
export async function verifyStoredChunks(
  storageKey: string,
  totalChunks: number,
  expectedFileSize?: number
): Promise<boolean> {
  const report = await verifyAndAssembleStoredChunks(storageKey, totalChunks, expectedFileSize);
  return report.verified;
}

/**
 * Checks whether the APK binary for a given release record actually exists in persistent storage.
 */
export async function hasApkBinary(release: ReleaseMetadata | null | undefined): Promise<boolean> {
  if (!release || !release.storageKey) return false;

  // 1. Check Cloud Firestore apk_chunks (primary persistent cross-instance store)
  try {
    const chunk0Snap = await serverGetDocumentById('apk_chunks', `${release.storageKey}_chunk_0`);
    if (chunk0Snap.exists && chunk0Snap.data) {
      const bytes = extractBinaryBuffer(chunk0Snap.data.data);
      if (bytes && isValidApkHeader(bytes)) {
        return true;
      }
    }
  } catch (err) {
    logStorageNotice('hasApkBinary Firestore notice', err);
  }

  // 2. Check local disk only when not on Vercel serverless (or if bundled in repo)
  const bundledFile = path.resolve(process.cwd(), '.data', 'apks', release.storageKey);
  if (fs.existsSync(bundledFile)) {
    return true;
  }

  return false;
}

/**
 * Saves uploaded APK file buffer persistently to Cloud Firestore (`apk_chunks`),
 * calculates SHA-256 checksum and size, and caches locally for current invocation.
 */
export async function storeApkBuffer(
  buffer: Buffer,
  originalFilename: string
): Promise<{
  storageKey: string;
  storagePath: string;
  chunkCount: number;
  fileSize: number;
  fileSizeFormatted: string;
  sha256: string;
}> {
  // Validate ZIP / APK Magic Bytes ('PK\x03\x04')
  if (!isValidApkHeader(buffer)) {
    throw new Error('Invalid APK file: Header does not match Android Package / ZIP format (magic bytes PK\\x03\\x04).');
  }

  // Calculate genuine SHA-256 checksum server-side
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  const fileSize = buffer.length;
  const fileSizeFormatted = formatBytes(fileSize);

  // Generate unique storage key
  const safeBase = path.basename(originalFilename).replace(/[^a-zA-Z0-9._-]/g, '_');
  const storageKey = `${Date.now()}-${safeBase}`;
  const storagePath = `apk_chunks/${storageKey}`;
  const totalChunks = Math.ceil(buffer.length / APK_CHUNK_SIZE);

  // 1. Persist all chunks to Cloud Firestore `apk_chunks` (primary persistent storage)
  for (let i = 0; i < totalChunks; i += 3) {
    const batchPromises: Promise<void>[] = [];
    for (let j = i; j < Math.min(i + 3, totalChunks); j++) {
      const slice = buffer.subarray(j * APK_CHUNK_SIZE, Math.min((j + 1) * APK_CHUNK_SIZE, buffer.length));
      batchPromises.push(storeApkChunk(storageKey, j, totalChunks, slice));
    }
    await Promise.all(batchPromises);
  }

  // 2. Cache in local disk for fast access in current process/invocation
  try {
    ensureDataDirs();
    const { apksDir } = getStoragePaths();
    const targetPath = path.join(apksDir, storageKey);
    fs.writeFileSync(targetPath, buffer);
  } catch (err) {
    console.warn('Local APK cache write notice:', err);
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
 * Retrieves APK binary buffer persistently across Vercel serverless invocations.
 * Checks local cache first, then reassembles binary chunks from Cloud Firestore `apk_chunks`
 * in controlled concurrent batches.
 */
export async function getApkBuffer(
  storageKey: string,
  storagePath?: string,
  chunkCount?: number
): Promise<Buffer | null> {
  if (!storageKey) return null;

  // 1. Check local cache first
  ensureDataDirs();
  const { apksDir } = getStoragePaths();
  const localPath = path.join(apksDir, storageKey);
  if (fs.existsSync(localPath)) {
    try {
      const cached = fs.readFileSync(localPath);
      if (isValidApkHeader(cached)) {
        return cached;
      }
    } catch (e) {
      console.warn('Local APK cache read error:', e);
    }
  }

  // Check bundled repository file
  const bundledFile = path.resolve(process.cwd(), '.data', 'apks', storageKey);
  if (fs.existsSync(bundledFile)) {
    try {
      const bundled = fs.readFileSync(bundledFile);
      if (isValidApkHeader(bundled)) {
        return bundled;
      }
    } catch (e) {
      console.warn('Bundled APK read error:', e);
    }
  }

  // 2. Download permanently from Cloud Firestore `apk_chunks` across separate Vercel Lambdas
  try {
    let total = chunkCount && chunkCount > 0 ? chunkCount : 0;

    if (!total) {
      const snap0 = await serverGetDocumentById('apk_chunks', `${storageKey}_chunk_0`);
      if (snap0.exists && snap0.data) {
        total = Number(snap0.data.totalChunks) || 1;
      }
    }

    if (total > 0) {
      const report = await verifyAndAssembleStoredChunks(storageKey, total);
      if (report.verified && report.apkBuffer) {
        return report.apkBuffer;
      }
    }
  } catch (err) {
    console.error(`Firestore apk_chunks download error for ${storageKey}:`, err);
  }

  return null;
}

export function getApkFilePath(storageKey: string): string | null {
  ensureDataDirs();
  const { apksDir } = getStoragePaths();
  const filePath = path.join(apksDir, storageKey);
  if (fs.existsSync(filePath)) {
    return filePath;
  }
  const bundledFile = path.resolve(process.cwd(), '.data', 'apks', storageKey);
  if (fs.existsSync(bundledFile)) {
    return bundledFile;
  }
  return null;
}
