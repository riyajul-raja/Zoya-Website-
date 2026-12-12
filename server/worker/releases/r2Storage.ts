/**
 * Cloudflare R2 Direct Multipart Upload & Zero-Buffering Verification Service.
 *
 * Architecture designed for Cloudflare Workers Free Tier (10 ms CPU, 128 MB RAM, 50 subrequests):
 * - Browser/admin client uploads APK parts directly to Cloudflare R2 via short-lived (15 min)
 *   AWS SigV4 presigned PUT URLs with signed `x-amz-checksum-sha256` integrity headers.
 * - Worker NEVER buffers, decodes, hashes, or proxies the 27.49 MB APK binary.
 * - On completion, Worker completes the R2 multipart upload via binding, verifies object size
 *   via `head()`, and inspects ZIP/AndroidManifest.xml using zero-buffering byte-range reads
 *   (`parseApkFromRangeReader`) reading only ~50–150 KB out of a 27+ MB APK.
 * - Public APK downloads redirect (302) directly to R2 public URL or 15-min presigned R2 GET URL,
 *   with zero-copy R2 binding stream fallback for local dev/testing.
 */

import { encodeUtf8, randomBase64Url, sha256Hex } from '../auth/crypto';
import type { WorkerFirestoreAdapter } from '../firestore/adapter';
import type { WorkerEnv, WorkerR2Bucket, WorkerR2Object } from '../types';
import {
  type ExtractedApkMetadata,
  OFFICIAL_ZOYA_PACKAGE,
  isValidApkHeader,
  parseApkFromRangeReader,
} from './apkParser';
import type { ReleaseMetadata } from './storage';

export const R2_MIN_PART_SIZE = 5 * 1024 * 1024; // 5 MiB (S3 / R2 multipart minimum for non-final parts)
export const R2_DEFAULT_PART_SIZE = 5 * 1024 * 1024; // 5 MiB => 6 parts for a 27.49 MB APK
export const R2_MAX_PART_SIZE = 20 * 1024 * 1024; // 20 MiB upper cap per part
export const R2_MAX_APK_FILE_SIZE = 100 * 1024 * 1024; // 100 MiB safety cap
export const R2_MAX_PARTS = 100;
export const R2_PRESIGN_TTL_SECONDS = 900; // 15 minutes
export const R2_UPLOAD_SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export const R2_UPLOAD_SESSIONS_COLLECTION = 'apk_upload_sessions';
const MAX_EXPIRED_SESSION_CLEANUPS_PER_INIT = 3;

export interface R2StorageConfig {
  bucketBindingAvailable: boolean;
  presignConfigured: boolean;
  publicBaseUrl: string;
  accountId: string;
  bucketName: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export interface R2UploadedPartRecord {
  partNumber: number;
  etag: string;
  size: number;
  sha256: string;
  uploadedAt: string;
}

export interface R2UploadSessionDocument {
  id: string;
  ownerEmail: string;
  fileFingerprint: string;
  fileName: string;
  fileSize: number;
  expectedSha256: string;
  partSize: number;
  totalParts: number;
  storageKey: string;
  r2ObjectKey: string;
  r2BucketName: string;
  r2UploadId: string;
  status: 'in_progress' | 'completed' | 'aborted' | 'failed';
  uploadedParts: Record<string, R2UploadedPartRecord>;
  draftReleaseId?: string;
  r2Etag?: string;
  compositeSha256?: string;
  createdAt: string;
  updatedAt: string;
  expiresAtMs: number;
}

export class WorkerR2StorageError extends Error {
  public readonly status: number;
  public readonly code: string;

  constructor(message: string, status = 500, code = 'R2_STORAGE_ERROR') {
    super(message);
    this.name = 'WorkerR2StorageError';
    this.status = status;
    this.code = code;
  }
}

function stripQuotes(value: unknown): string {
  const s = String(value ?? '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

function isPlaceholder(value: string): boolean {
  return !value || value.startsWith('CHANGE_ME') || value.startsWith('YOUR_');
}

export function getR2StorageConfig(
  env: Partial<WorkerEnv>,
  bucket: WorkerR2Bucket | null | undefined
): R2StorageConfig {
  const accountId = stripQuotes(env.R2_ACCOUNT_ID);
  const bucketName = stripQuotes(env.R2_BUCKET_NAME);
  const accessKeyId = stripQuotes(env.R2_ACCESS_KEY_ID);
  const secretAccessKey = stripQuotes(env.R2_SECRET_ACCESS_KEY);
  const publicBaseUrl = stripQuotes(env.R2_PUBLIC_BASE_URL).replace(/\/+$/, '');

  const presignConfigured = Boolean(
    !isPlaceholder(accountId) &&
      !isPlaceholder(bucketName) &&
      !isPlaceholder(accessKeyId) &&
      !isPlaceholder(secretAccessKey)
  );

  return {
    bucketBindingAvailable: Boolean(bucket),
    presignConfigured,
    publicBaseUrl: publicBaseUrl.startsWith('https://') ? publicBaseUrl : '',
    accountId: isPlaceholder(accountId) ? '' : accountId,
    bucketName: isPlaceholder(bucketName) ? '' : bucketName,
    accessKeyId: isPlaceholder(accessKeyId) ? '' : accessKeyId,
    secretAccessKey: isPlaceholder(secretAccessKey) ? '' : secretAccessKey,
  };
}

/**
 * AWS SigV4 RFC 3986 URI encoding.
 */
function awsEncodeUriComponent(input: string): string {
  return encodeURIComponent(input).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function awsEncodeS3Path(key: string): string {
  return key
    .split('/')
    .map((seg) => awsEncodeUriComponent(seg))
    .join('/');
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

async function hmacSha256Raw(
  keyBytes: Uint8Array | string,
  message: string
): Promise<Uint8Array> {
  const rawKey = typeof keyBytes === 'string' ? encodeUtf8(keyBytes) : keyBytes;
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(rawKey),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', cryptoKey, toArrayBuffer(encodeUtf8(message)));
  return new Uint8Array(sig);
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export function hexSha256ToBase64(sha256HexStr: string): string {
  const clean = sha256HexStr.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(clean)) {
    throw new WorkerR2StorageError('Invalid SHA-256 hex digest.', 400, 'INVALID_SHA256');
  }
  let binary = '';
  for (let i = 0; i < 64; i += 2) {
    binary += String.fromCharCode(parseInt(clean.slice(i, i + 2), 16));
  }
  return btoa(binary);
}

function formatAmzDate(nowMs: number): { amzDate: string; dateStamp: string } {
  const d = new Date(nowMs);
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  const dateStamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
  const amzDate = `${dateStamp}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
  return { amzDate, dateStamp };
}

export interface CreateR2PresignedUrlOptions {
  method: 'PUT' | 'GET' | 'HEAD';
  accountId: string;
  bucketName: string;
  objectKey: string;
  accessKeyId: string;
  secretAccessKey: string;
  expiresInSeconds?: number;
  queryParams?: Record<string, string>;
  signedExtraHeaders?: Record<string, string>;
  nowMs?: number;
}

/**
 * Generates an AWS SigV4 presigned URL targeting Cloudflare R2 S3-compatible endpoint:
 * `https://{accountId}.r2.cloudflarestorage.com/{bucketName}/{objectKey}?...`
 *
 * Uses pure WebCrypto HMAC-SHA256 + SHA-256 (zero Node.js dependencies, <0.5 ms CPU).
 */
export async function createR2PresignedUrl(
  options: CreateR2PresignedUrlOptions
): Promise<{
  url: string;
  expiresAt: string;
  expiresInSeconds: number;
  requiredHeaders: Record<string, string>;
}> {
  const method = options.method.toUpperCase() as 'PUT' | 'GET' | 'HEAD';
  const region = 'auto';
  const service = 's3';
  const nowMs = options.nowMs ?? Date.now();
  const expiresInSeconds = Math.max(
    60,
    Math.min(R2_PRESIGN_TTL_SECONDS, Math.floor(options.expiresInSeconds ?? R2_PRESIGN_TTL_SECONDS))
  );

  const host = `${options.accountId}.r2.cloudflarestorage.com`;
  const canonicalUri = `/${awsEncodeUriComponent(options.bucketName)}/${awsEncodeS3Path(
    options.objectKey
  )}`;
  const { amzDate, dateStamp } = formatAmzDate(nowMs);
  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;

  // Normalize headers to lowercase and always sign `host` plus any required extra headers
  const headerMap = new Map<string, string>();
  headerMap.set('host', host);
  const requiredHeaders: Record<string, string> = {};

  if (options.signedExtraHeaders) {
    for (const [k, v] of Object.entries(options.signedExtraHeaders)) {
      const lowerKey = k.trim().toLowerCase();
      const trimmedVal = String(v ?? '').trim();
      if (!lowerKey || !trimmedVal || lowerKey === 'host') continue;
      headerMap.set(lowerKey, trimmedVal);
      requiredHeaders[lowerKey] = trimmedVal;
    }
  }

  const sortedHeaderKeys = Array.from(headerMap.keys()).sort();
  const signedHeadersStr = sortedHeaderKeys.join(';');
  const canonicalHeaders = sortedHeaderKeys
    .map((k) => `${k}:${headerMap.get(k)!.replace(/\s+/g, ' ').trim()}\n`)
    .join('');

  const queryEntries: Array<[string, string]> = [];
  if (options.queryParams) {
    for (const [k, v] of Object.entries(options.queryParams)) {
      if (v === undefined || v === null) continue;
      queryEntries.push([k, String(v)]);
    }
  }
  queryEntries.push(['X-Amz-Algorithm', 'AWS4-HMAC-SHA256']);
  queryEntries.push(['X-Amz-Credential', `${options.accessKeyId}/${credentialScope}`]);
  queryEntries.push(['X-Amz-Date', amzDate]);
  queryEntries.push(['X-Amz-Expires', String(expiresInSeconds)]);
  queryEntries.push(['X-Amz-SignedHeaders', signedHeadersStr]);

  const encodedQueryEntries = queryEntries
    .map(([k, v]) => [awsEncodeUriComponent(k), awsEncodeUriComponent(v)] as [string, string])
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1));

  const canonicalQueryString = encodedQueryEntries.map(([k, v]) => `${k}=${v}`).join('&');

  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeadersStr,
    'UNSIGNED-PAYLOAD',
  ].join('\n');

  const canonicalRequestHash = await sha256Hex(canonicalRequest);
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    canonicalRequestHash,
  ].join('\n');

  const kDate = await hmacSha256Raw(`AWS4${options.secretAccessKey}`, dateStamp);
  const kRegion = await hmacSha256Raw(kDate, region);
  const kService = await hmacSha256Raw(kRegion, service);
  const kSigning = await hmacSha256Raw(kService, 'aws4_request');
  const signatureBytes = await hmacSha256Raw(kSigning, stringToSign);
  const signatureHex = bytesToHex(signatureBytes);

  const url = `https://${host}${canonicalUri}?${canonicalQueryString}&X-Amz-Signature=${signatureHex}`;
  return {
    url,
    expiresAt: new Date(nowMs + expiresInSeconds * 1000).toISOString(),
    expiresInSeconds,
    requiredHeaders,
  };
}

export async function computeR2CompositePartsSha256(
  parts: Array<{ partNumber: number; size: number; sha256: string }>
): Promise<string> {
  const ordered = [...parts].sort((a, b) => a.partNumber - b.partNumber);
  const descriptor = ordered
    .map((p) => `${p.partNumber}:${p.size}:${p.sha256.trim().toLowerCase()}`)
    .join('|');
  return sha256Hex(`zoya_r2_parts_v1:${descriptor}`);
}

export function normalizeR2Etag(rawEtag: string): string {
  const cleaned = rawEtag.trim().replace(/^W\//i, '').replace(/^"+|"+$/g, '').trim();
  if (!cleaned || cleaned.length > 128 || !/^[A-Za-z0-9._-]+$/.test(cleaned)) {
    throw new WorkerR2StorageError(
      'Invalid or missing ETag returned by R2 part upload.',
      400,
      'INVALID_PART_ETAG'
    );
  }
  return cleaned;
}

export function computeExpectedR2PartSize(
  fileSize: number,
  partSize: number,
  partNumber: number,
  totalParts: number
): number {
  if (partNumber < totalParts) {
    return partSize;
  }
  const offset = (totalParts - 1) * partSize;
  return fileSize - offset;
}

export function buildR2ApkObjectKey(
  env: Partial<WorkerEnv>,
  storageKey: string
): string {
  const envPrefix = (env.ZOYA_ENVIRONMENT || 'production')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '');
  const prefix = envPrefix && envPrefix !== 'production' ? `apks/${envPrefix}` : 'apks';
  return `${prefix}/${storageKey}`;
}

export async function getR2UploadSession(
  firestore: WorkerFirestoreAdapter,
  sessionId: string
): Promise<R2UploadSessionDocument | null> {
  if (!sessionId || !/^[A-Za-z0-9_-]{8,128}$/.test(sessionId)) {
    return null;
  }
  const snap = await firestore.getDocumentById(R2_UPLOAD_SESSIONS_COLLECTION, sessionId);
  if (!snap.exists || !snap.data) {
    return null;
  }
  return snap.data as unknown as R2UploadSessionDocument;
}

function summarizeSessionForClient(session: R2UploadSessionDocument) {
  const uploadedPartsList = Object.values(session.uploadedParts || {})
    .filter((p) => p && Number.isInteger(p.partNumber))
    .sort((a, b) => a.partNumber - b.partNumber);
  const uploadedBytes = uploadedPartsList.reduce((acc, p) => acc + (Number(p.size) || 0), 0);

  return {
    uploadSessionId: session.id,
    storageKey: session.storageKey,
    fileName: session.fileName,
    fileSize: session.fileSize,
    expectedSha256: session.expectedSha256,
    partSize: session.partSize,
    totalParts: session.totalParts,
    status: session.status,
    uploadedPartNumbers: uploadedPartsList.map((p) => p.partNumber),
    uploadedParts: uploadedPartsList.map((p) => ({
      partNumber: p.partNumber,
      etag: p.etag,
      size: p.size,
      sha256: p.sha256,
    })),
    uploadedBytes,
    expiresAt: new Date(session.expiresAtMs).toISOString(),
  };
}

async function cleanupExpiredAbandonedR2Sessions(
  firestore: WorkerFirestoreAdapter,
  bucket: WorkerR2Bucket,
  nowMs: number
): Promise<number> {
  let cleaned = 0;
  try {
    const docs = await firestore.queryDocumentsEq(
      R2_UPLOAD_SESSIONS_COLLECTION,
      'status',
      'in_progress',
      25
    );

    for (const snap of docs) {
      if (cleaned >= MAX_EXPIRED_SESSION_CLEANUPS_PER_INIT) break;
      const session = snap.data as unknown as R2UploadSessionDocument;
      if (!session || !session.id) continue;
      if (typeof session.expiresAtMs !== 'number' || session.expiresAtMs > nowMs) continue;

      try {
        const multipart = bucket.resumeMultipartUpload(session.r2ObjectKey, session.r2UploadId);
        await multipart.abort();
      } catch {
        // Upload may already have expired or been aborted on R2
      }
      await firestore.setDocumentById(
        R2_UPLOAD_SESSIONS_COLLECTION,
        session.id,
        {
          status: 'aborted',
          updatedAt: new Date(nowMs).toISOString(),
        },
        { merge: true }
      );
      cleaned++;
    }
  } catch (err) {
    console.warn('R2 abandoned session cleanup notice:', err);
  }
  return cleaned;
}

export async function initR2MultipartUploadSession(params: {
  firestore: WorkerFirestoreAdapter;
  bucket: WorkerR2Bucket;
  env: Partial<WorkerEnv>;
  ownerEmail: string;
  fileName: string;
  fileSize: number;
  sha256: string;
  requestedPartSize?: number;
  existingSessionId?: string;
  nowMs?: number;
}): Promise<{
  resumed: boolean;
  session: ReturnType<typeof summarizeSessionForClient>;
}> {
  const nowMs = params.nowMs ?? Date.now();
  const config = getR2StorageConfig(params.env, params.bucket);
  if (!config.bucketBindingAvailable || !config.presignConfigured) {
    throw new WorkerR2StorageError(
      'Cloudflare R2 direct multipart upload is not fully configured on this Worker. Set APK_BUCKET binding and R2_ACCOUNT_ID, R2_BUCKET_NAME, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY.',
      503,
      'R2_STORAGE_NOT_CONFIGURED'
    );
  }

  const cleanFileName = (params.fileName || '').trim().split(/[/\\]/).pop() || '';
  if (!cleanFileName || !cleanFileName.toLowerCase().endsWith('.apk')) {
    throw new WorkerR2StorageError(
      'Invalid filename: Only .apk Android package files are allowed.',
      400,
      'INVALID_APK_FILENAME'
    );
  }
  if (
    !Number.isSafeInteger(params.fileSize) ||
    params.fileSize < 64 ||
    params.fileSize > R2_MAX_APK_FILE_SIZE
  ) {
    throw new WorkerR2StorageError(
      `Invalid APK file size: must be between 64 bytes and ${Math.floor(R2_MAX_APK_FILE_SIZE / (1024 * 1024))} MB.`,
      400,
      'INVALID_APK_SIZE'
    );
  }

  const cleanSha256 = (params.sha256 || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(cleanSha256)) {
    throw new WorkerR2StorageError(
      'Valid 64-character hex SHA-256 checksum is required to initialize direct R2 upload.',
      400,
      'INVALID_SHA256'
    );
  }

  const ownerEmail = params.ownerEmail.trim().toLowerCase();
  const fileFingerprint = `${cleanFileName}:${params.fileSize}:${cleanSha256}`;

  // 1. Resume explicit session if still valid and owned by caller
  if (params.existingSessionId) {
    const existing = await getR2UploadSession(params.firestore, params.existingSessionId);
    if (
      existing &&
      existing.status === 'in_progress' &&
      existing.ownerEmail === ownerEmail &&
      existing.fileFingerprint === fileFingerprint &&
      existing.expiresAtMs > nowMs
    ) {
      return {
        resumed: true,
        session: summarizeSessionForClient(existing),
      };
    }
  }

  // 2. Duplicate upload protection: reuse an active matching in_progress session for same admin & APK
  try {
    const activeSessions = await params.firestore.queryDocumentsEq(
      R2_UPLOAD_SESSIONS_COLLECTION,
      'fileFingerprint',
      fileFingerprint,
      10
    );
    for (const snap of activeSessions) {
      const candidate = snap.data as unknown as R2UploadSessionDocument;
      if (
        candidate &&
        candidate.status === 'in_progress' &&
        candidate.ownerEmail === ownerEmail &&
        typeof candidate.expiresAtMs === 'number' &&
        candidate.expiresAtMs > nowMs
      ) {
        return {
          resumed: true,
          session: summarizeSessionForClient(candidate),
        };
      }
    }
  } catch {
    // Non-fatal: continue to create a fresh session if query index is unavailable
  }

  // Opportunistic bounded cleanup of expired abandoned sessions
  await cleanupExpiredAbandonedR2Sessions(params.firestore, params.bucket, nowMs);

  // Determine compliant R2 part size (>= 5 MiB for multi-part; single-part for files <= 5 MiB)
  const requestedPart =
    typeof params.requestedPartSize === 'number' && Number.isFinite(params.requestedPartSize)
      ? Math.floor(params.requestedPartSize)
      : R2_DEFAULT_PART_SIZE;
  const partSize =
    params.fileSize <= R2_MIN_PART_SIZE
      ? params.fileSize
      : Math.max(R2_MIN_PART_SIZE, Math.min(R2_MAX_PART_SIZE, requestedPart));
  const totalParts = Math.ceil(params.fileSize / partSize);

  if (totalParts < 1 || totalParts > R2_MAX_PARTS) {
    throw new WorkerR2StorageError(
      `APK multipart count (${totalParts}) exceeds allowed maximum (${R2_MAX_PARTS} parts).`,
      400,
      'INVALID_PART_COUNT'
    );
  }

  const safeBase = cleanFileName.replace(/[^a-zA-Z0-9._-]/g, '_');
  const sessionId = `r2up_${randomBase64Url(18)}`;
  const storageKey = `${nowMs}-${safeBase}`;
  const r2ObjectKey = buildR2ApkObjectKey(params.env, storageKey);

  const multipart = await params.bucket.createMultipartUpload(r2ObjectKey, {
    httpMetadata: {
      contentType: 'application/vnd.android.package-archive',
      contentDisposition: `attachment; filename="${safeBase}"`,
      cacheControl: 'public, max-age=31536000, immutable',
    },
    customMetadata: {
      sha256: cleanSha256,
      originalFileName: cleanFileName,
      uploadSessionId: sessionId,
    },
  });

  const nowIso = new Date(nowMs).toISOString();
  const doc: R2UploadSessionDocument = {
    id: sessionId,
    ownerEmail,
    fileFingerprint,
    fileName: cleanFileName,
    fileSize: params.fileSize,
    expectedSha256: cleanSha256,
    partSize,
    totalParts,
    storageKey,
    r2ObjectKey,
    r2BucketName: config.bucketName,
    r2UploadId: multipart.uploadId,
    status: 'in_progress',
    uploadedParts: {},
    createdAt: nowIso,
    updatedAt: nowIso,
    expiresAtMs: nowMs + R2_UPLOAD_SESSION_TTL_MS,
  };

  await params.firestore.setDocumentById(R2_UPLOAD_SESSIONS_COLLECTION, sessionId, doc);

  return {
    resumed: false,
    session: summarizeSessionForClient(doc),
  };
}

export async function createR2PresignedPartUploadUrl(params: {
  firestore: WorkerFirestoreAdapter;
  env: Partial<WorkerEnv>;
  bucket: WorkerR2Bucket;
  ownerEmail: string;
  uploadSessionId: string;
  partNumber: number;
  partSize: number;
  partSha256: string;
  nowMs?: number;
}): Promise<{
  uploadSessionId: string;
  partNumber: number;
  uploadUrl: string;
  method: 'PUT';
  requiredHeaders: Record<string, string>;
  expiresAt: string;
  expiresInSeconds: number;
}> {
  const nowMs = params.nowMs ?? Date.now();
  const config = getR2StorageConfig(params.env, params.bucket);
  if (!config.presignConfigured) {
    throw new WorkerR2StorageError(
      'Cloudflare R2 presigning credentials are not configured.',
      503,
      'R2_STORAGE_NOT_CONFIGURED'
    );
  }

  const session = await getR2UploadSession(params.firestore, params.uploadSessionId);
  if (!session) {
    throw new WorkerR2StorageError('R2 upload session not found.', 404, 'UPLOAD_SESSION_NOT_FOUND');
  }
  if (session.ownerEmail !== params.ownerEmail.trim().toLowerCase()) {
    throw new WorkerR2StorageError(
      'Forbidden: Upload session belongs to a different admin account.',
      403,
      'UPLOAD_SESSION_FORBIDDEN'
    );
  }
  if (session.status !== 'in_progress') {
    throw new WorkerR2StorageError(
      `Upload session is no longer active (status: ${session.status}).`,
      409,
      'UPLOAD_SESSION_NOT_ACTIVE'
    );
  }
  if (session.expiresAtMs <= nowMs) {
    throw new WorkerR2StorageError(
      'Upload session has expired. Please start a fresh APK upload.',
      410,
      'UPLOAD_SESSION_EXPIRED'
    );
  }

  if (
    !Number.isInteger(params.partNumber) ||
    params.partNumber < 1 ||
    params.partNumber > session.totalParts
  ) {
    throw new WorkerR2StorageError(
      `Invalid partNumber ${params.partNumber} (expected 1..${session.totalParts}).`,
      400,
      'INVALID_PART_NUMBER'
    );
  }

  const expectedPartBytes = computeExpectedR2PartSize(
    session.fileSize,
    session.partSize,
    params.partNumber,
    session.totalParts
  );
  if (params.partSize !== expectedPartBytes) {
    throw new WorkerR2StorageError(
      `Part ${params.partNumber} size mismatch: expected ${expectedPartBytes} bytes, got ${params.partSize} bytes.`,
      400,
      'PART_SIZE_MISMATCH'
    );
  }

  const checksumBase64 = hexSha256ToBase64(params.partSha256);

  // Single-part uploads must match the full-file SHA-256 directly
  if (session.totalParts === 1) {
    if (params.partSha256.trim().toLowerCase() !== session.expectedSha256) {
      throw new WorkerR2StorageError(
        'Single-part APK SHA-256 does not match the initialized file checksum.',
        400,
        'PART_SHA256_MISMATCH'
      );
    }
  }

  const presigned = await createR2PresignedUrl({
    method: 'PUT',
    accountId: config.accountId,
    bucketName: session.r2BucketName || config.bucketName,
    objectKey: session.r2ObjectKey,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    expiresInSeconds: R2_PRESIGN_TTL_SECONDS,
    queryParams: {
      partNumber: String(params.partNumber),
      uploadId: session.r2UploadId,
    },
    signedExtraHeaders: {
      'x-amz-checksum-sha256': checksumBase64,
    },
    nowMs,
  });

  return {
    uploadSessionId: session.id,
    partNumber: params.partNumber,
    uploadUrl: presigned.url,
    method: 'PUT',
    requiredHeaders: presigned.requiredHeaders,
    expiresAt: presigned.expiresAt,
    expiresInSeconds: presigned.expiresInSeconds,
  };
}

export async function recordR2UploadedPart(params: {
  firestore: WorkerFirestoreAdapter;
  ownerEmail: string;
  uploadSessionId: string;
  partNumber: number;
  etag: string;
  size: number;
  partSha256: string;
  nowMs?: number;
}): Promise<ReturnType<typeof summarizeSessionForClient>> {
  const nowMs = params.nowMs ?? Date.now();
  const session = await getR2UploadSession(params.firestore, params.uploadSessionId);
  if (!session) {
    throw new WorkerR2StorageError('R2 upload session not found.', 404, 'UPLOAD_SESSION_NOT_FOUND');
  }
  if (session.ownerEmail !== params.ownerEmail.trim().toLowerCase()) {
    throw new WorkerR2StorageError(
      'Forbidden: Upload session belongs to a different admin account.',
      403,
      'UPLOAD_SESSION_FORBIDDEN'
    );
  }
  if (session.status !== 'in_progress') {
    throw new WorkerR2StorageError(
      `Cannot record part: upload session is ${session.status}.`,
      409,
      'UPLOAD_SESSION_NOT_ACTIVE'
    );
  }
  if (
    !Number.isInteger(params.partNumber) ||
    params.partNumber < 1 ||
    params.partNumber > session.totalParts
  ) {
    throw new WorkerR2StorageError(
      `Invalid partNumber ${params.partNumber} (expected 1..${session.totalParts}).`,
      400,
      'INVALID_PART_NUMBER'
    );
  }

  const expectedPartBytes = computeExpectedR2PartSize(
    session.fileSize,
    session.partSize,
    params.partNumber,
    session.totalParts
  );
  if (params.size !== expectedPartBytes) {
    throw new WorkerR2StorageError(
      `Part ${params.partNumber} size (${params.size}) does not match expected size (${expectedPartBytes}).`,
      400,
      'PART_SIZE_MISMATCH'
    );
  }

  const cleanPartSha = (params.partSha256 || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(cleanPartSha)) {
    throw new WorkerR2StorageError('Invalid part SHA-256 digest.', 400, 'INVALID_SHA256');
  }
  const cleanEtag = normalizeR2Etag(params.etag);

  const nowIso = new Date(nowMs).toISOString();
  const partRecord: R2UploadedPartRecord = {
    partNumber: params.partNumber,
    etag: cleanEtag,
    size: params.size,
    sha256: cleanPartSha,
    uploadedAt: nowIso,
  };

  // Use atomic transaction so parallel part completions never overwrite each other
  const updatedSession = await params.firestore.runTransaction(async (tx) => {
    const snap = await tx.get(R2_UPLOAD_SESSIONS_COLLECTION, session.id);
    if (!snap.exists || !snap.data) {
      throw new WorkerR2StorageError('R2 upload session not found.', 404, 'UPLOAD_SESSION_NOT_FOUND');
    }
    const current = snap.data as unknown as R2UploadSessionDocument;
    if (current.status !== 'in_progress') {
      throw new WorkerR2StorageError(
        `Cannot record part: upload session is ${current.status}.`,
        409,
        'UPLOAD_SESSION_NOT_ACTIVE'
      );
    }
    const nextParts: Record<string, R2UploadedPartRecord> = {
      ...(current.uploadedParts || {}),
      [String(params.partNumber)]: partRecord,
    };
    const nextDoc: R2UploadSessionDocument = {
      ...current,
      uploadedParts: nextParts,
      updatedAt: nowIso,
    };
    tx.set(R2_UPLOAD_SESSIONS_COLLECTION, session.id, nextDoc);
    return nextDoc;
  });

  return summarizeSessionForClient(updatedSession);
}

export async function getR2UploadSessionStatus(params: {
  firestore: WorkerFirestoreAdapter;
  ownerEmail: string;
  uploadSessionId: string;
}): Promise<ReturnType<typeof summarizeSessionForClient>> {
  const session = await getR2UploadSession(params.firestore, params.uploadSessionId);
  if (!session) {
    throw new WorkerR2StorageError('R2 upload session not found.', 404, 'UPLOAD_SESSION_NOT_FOUND');
  }
  if (session.ownerEmail !== params.ownerEmail.trim().toLowerCase()) {
    throw new WorkerR2StorageError(
      'Forbidden: Upload session belongs to a different admin account.',
      403,
      'UPLOAD_SESSION_FORBIDDEN'
    );
  }
  return summarizeSessionForClient(session);
}

export async function abortR2UploadSession(params: {
  firestore: WorkerFirestoreAdapter;
  bucket: WorkerR2Bucket;
  ownerEmail: string;
  uploadSessionId: string;
  nowMs?: number;
}): Promise<{ aborted: boolean; uploadSessionId: string }> {
  const nowMs = params.nowMs ?? Date.now();
  const session = await getR2UploadSession(params.firestore, params.uploadSessionId);
  if (!session) {
    throw new WorkerR2StorageError('R2 upload session not found.', 404, 'UPLOAD_SESSION_NOT_FOUND');
  }
  if (session.ownerEmail !== params.ownerEmail.trim().toLowerCase()) {
    throw new WorkerR2StorageError(
      'Forbidden: Upload session belongs to a different admin account.',
      403,
      'UPLOAD_SESSION_FORBIDDEN'
    );
  }
  if (session.status === 'completed') {
    throw new WorkerR2StorageError(
      'Upload session is already completed and cannot be aborted.',
      409,
      'UPLOAD_SESSION_ALREADY_COMPLETED'
    );
  }

  try {
    const multipart = params.bucket.resumeMultipartUpload(session.r2ObjectKey, session.r2UploadId);
    await multipart.abort();
  } catch {
    // Already aborted or expired on R2
  }

  await params.firestore.setDocumentById(
    R2_UPLOAD_SESSIONS_COLLECTION,
    session.id,
    {
      status: 'aborted',
      updatedAt: new Date(nowMs).toISOString(),
    },
    { merge: true }
  );

  return {
    aborted: true,
    uploadSessionId: session.id,
  };
}

export interface CompletedR2UploadVerification {
  session: R2UploadSessionDocument;
  r2Object: WorkerR2Object;
  apkMeta: ExtractedApkMetadata;
  compositeSha256: string;
  totalBytesReadForInspection: number;
}

/**
 * Completes the R2 multipart upload, verifies object size & cryptographic part manifest,
 * and inspects the APK's ZIP + binary `AndroidManifest.xml` using zero-buffering R2 range reads.
 *
 * Automatically deletes the R2 object and marks the session failed if any validation fails.
 */
export async function completeAndVerifyR2MultipartUpload(params: {
  firestore: WorkerFirestoreAdapter;
  bucket: WorkerR2Bucket;
  ownerEmail: string;
  uploadSessionId: string;
  clientSha256?: string;
  clientCompositeSha256?: string;
  partsFromClient?: Array<{ partNumber: number; etag: string; size?: number; sha256?: string }>;
  latestPublishedVersionCode?: number | null;
  nowMs?: number;
}): Promise<CompletedR2UploadVerification> {
  const nowMs = params.nowMs ?? Date.now();
  const session = await getR2UploadSession(params.firestore, params.uploadSessionId);
  if (!session) {
    throw new WorkerR2StorageError('R2 upload session not found.', 404, 'UPLOAD_SESSION_NOT_FOUND');
  }
  if (session.ownerEmail !== params.ownerEmail.trim().toLowerCase()) {
    throw new WorkerR2StorageError(
      'Forbidden: Upload session belongs to a different admin account.',
      403,
      'UPLOAD_SESSION_FORBIDDEN'
    );
  }
  if (session.status !== 'in_progress') {
    throw new WorkerR2StorageError(
      `Upload session is not active (status: ${session.status}).`,
      409,
      'UPLOAD_SESSION_NOT_ACTIVE'
    );
  }
  if (session.expiresAtMs <= nowMs) {
    throw new WorkerR2StorageError(
      'Upload session has expired. Please start a new upload.',
      410,
      'UPLOAD_SESSION_EXPIRED'
    );
  }

  if (params.clientSha256) {
    if (params.clientSha256.trim().toLowerCase() !== session.expectedSha256) {
      throw new WorkerR2StorageError(
        'Client SHA-256 checksum does not match the initialized R2 upload session.',
        400,
        'SHA256_MISMATCH'
      );
    }
  }

  // Merge verified stored parts with any client-supplied part completions (still validated strictly)
  const storedParts: Record<string, R2UploadedPartRecord> = { ...(session.uploadedParts || {}) };
  if (Array.isArray(params.partsFromClient)) {
    for (const p of params.partsFromClient) {
      if (!p || !Number.isInteger(p.partNumber)) continue;
      if (storedParts[String(p.partNumber)]) continue;
      if (p.partNumber < 1 || p.partNumber > session.totalParts) continue;
      const expectedBytes = computeExpectedR2PartSize(
        session.fileSize,
        session.partSize,
        p.partNumber,
        session.totalParts
      );
      if (typeof p.size === 'number' && p.size !== expectedBytes) continue;
      if (typeof p.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(p.sha256.trim()) && p.etag) {
        storedParts[String(p.partNumber)] = {
          partNumber: p.partNumber,
          etag: normalizeR2Etag(p.etag),
          size: expectedBytes,
          sha256: p.sha256.trim().toLowerCase(),
          uploadedAt: new Date(nowMs).toISOString(),
        };
      }
    }
  }

  const missingParts: number[] = [];
  const orderedParts: R2UploadedPartRecord[] = [];
  let sumBytes = 0;

  for (let pn = 1; pn <= session.totalParts; pn++) {
    const rec = storedParts[String(pn)];
    const expectedBytes = computeExpectedR2PartSize(
      session.fileSize,
      session.partSize,
      pn,
      session.totalParts
    );
    if (!rec || rec.size !== expectedBytes || !rec.etag || !/^[a-f0-9]{64}$/.test(rec.sha256)) {
      missingParts.push(pn);
    } else {
      orderedParts.push(rec);
      sumBytes += rec.size;
    }
  }

  if (missingParts.length > 0) {
    const err = new WorkerR2StorageError(
      `Cannot complete R2 upload: missing or unverified part(s) [${missingParts.join(', ')}].`,
      409,
      'INCOMPLETE_OR_CORRUPTED_PARTS'
    );
    (err as any).missingParts = missingParts;
    throw err;
  }

  if (sumBytes !== session.fileSize) {
    throw new WorkerR2StorageError(
      `Uploaded part sizes sum to ${sumBytes} bytes, expected ${session.fileSize} bytes.`,
      400,
      'APK_SIZE_MISMATCH'
    );
  }

  // Single-part direct SHA-256 verification
  if (session.totalParts === 1 && orderedParts[0].sha256 !== session.expectedSha256) {
    throw new WorkerR2StorageError(
      'Uploaded single-part SHA-256 does not match expected APK SHA-256.',
      400,
      'SHA256_MISMATCH'
    );
  }

  // Deterministic composite SHA-256 over all R2-checksummed parts
  const compositeSha256 = await computeR2CompositePartsSha256(orderedParts);
  if (
    params.clientCompositeSha256 &&
    params.clientCompositeSha256.trim().toLowerCase() !== compositeSha256
  ) {
    throw new WorkerR2StorageError(
      'Multipart composite SHA-256 integrity mismatch.',
      400,
      'COMPOSITE_SHA256_MISMATCH'
    );
  }

  // Complete R2 multipart upload (zero bytes pass through Worker!)
  const multipart = params.bucket.resumeMultipartUpload(session.r2ObjectKey, session.r2UploadId);
  let completedObject: WorkerR2Object;
  try {
    completedObject = await multipart.complete(
      orderedParts.map((p) => ({ partNumber: p.partNumber, etag: p.etag }))
    );
  } catch (err) {
    throw new WorkerR2StorageError(
      `Failed to complete R2 multipart upload: ${err instanceof Error ? err.message : String(err)}`,
      502,
      'R2_MULTIPART_COMPLETE_FAILED'
    );
  }

  // Verify completed R2 object metadata and inspect APK via byte-range reads only
  let totalBytesReadForInspection = 0;
  try {
    const headObj = await params.bucket.head(session.r2ObjectKey);
    if (!headObj) {
      throw new WorkerR2StorageError(
        'Completed R2 APK object could not be found during verification.',
        502,
        'R2_OBJECT_MISSING_AFTER_COMPLETE'
      );
    }
    if (headObj.size !== session.fileSize) {
      throw new WorkerR2StorageError(
        `Completed R2 APK size (${headObj.size} bytes) does not match expected size (${session.fileSize} bytes).`,
        400,
        'APK_SIZE_MISMATCH'
      );
    }

    const readR2Range = async (offset: number, length: number): Promise<Uint8Array> => {
      if (length <= 0) return new Uint8Array(0);
      const obj = await params.bucket.get(session.r2ObjectKey, {
        range: { offset, length },
      });
      if (!obj) {
        throw new WorkerR2StorageError(
          'Failed to read byte range from R2 APK object.',
          502,
          'R2_RANGE_READ_FAILED'
        );
      }
      const buf = await obj.arrayBuffer();
      const bytes = new Uint8Array(buf);
      totalBytesReadForInspection += bytes.byteLength;
      return bytes;
    };

    const apkMeta = await parseApkFromRangeReader(headObj.size, readR2Range);

    if (apkMeta.packageName !== OFFICIAL_ZOYA_PACKAGE) {
      throw new WorkerR2StorageError(
        `Package name mismatch: Uploaded APK has package "${apkMeta.packageName}", but official Zoya package must be "${OFFICIAL_ZOYA_PACKAGE}".`,
        400,
        'INVALID_PACKAGE_NAME'
      );
    }

    if (
      typeof params.latestPublishedVersionCode === 'number' &&
      apkMeta.versionCode <= params.latestPublishedVersionCode
    ) {
      throw new WorkerR2StorageError(
        `Version code conflict: Uploaded APK has versionCode ${apkMeta.versionCode} (${apkMeta.versionName}), which is not higher than the currently published release (versionCode ${params.latestPublishedVersionCode}).`,
        409,
        'VERSION_CODE_CONFLICT'
      );
    }

    const finalizedSession: R2UploadSessionDocument = {
      ...session,
      uploadedParts: storedParts,
      status: 'completed',
      r2Etag: headObj.etag || completedObject.etag,
      compositeSha256,
      updatedAt: new Date(nowMs).toISOString(),
    };

    await params.firestore.setDocumentById(
      R2_UPLOAD_SESSIONS_COLLECTION,
      session.id,
      finalizedSession
    );

    return {
      session: finalizedSession,
      r2Object: headObj,
      apkMeta,
      compositeSha256,
      totalBytesReadForInspection,
    };
  } catch (err) {
    // Rejecting invalid APK: remove unverified R2 object immediately so no bad binary persists
    try {
      await params.bucket.delete(session.r2ObjectKey);
    } catch {
      // Ignore cleanup error
    }
    await params.firestore.setDocumentById(
      R2_UPLOAD_SESSIONS_COLLECTION,
      session.id,
      {
        status: 'failed',
        updatedAt: new Date(nowMs).toISOString(),
      },
      { merge: true }
    );
    if (err instanceof WorkerR2StorageError) {
      throw err;
    }
    throw new WorkerR2StorageError(
      err instanceof Error ? err.message : 'APK verification failed after R2 upload.',
      400,
      'APK_VERIFICATION_FAILED'
    );
  }
}

/**
 * Verifies an R2-backed release object exists, matches expected byte size, and starts with
 * valid APK ZIP magic bytes (`PK\x03\x04`) — reading ONLY 4 bytes!
 */
export async function verifyR2ReleaseObjectForPublish(
  bucket: WorkerR2Bucket | null | undefined,
  release: ReleaseMetadata
): Promise<{
  verified: boolean;
  r2ObjectKey: string;
  size: number;
  etag: string;
  reason?: string;
}> {
  const r2ObjectKey = typeof release.r2ObjectKey === 'string' ? release.r2ObjectKey.trim() : '';
  if (!r2ObjectKey) {
    return {
      verified: false,
      r2ObjectKey: '',
      size: 0,
      etag: '',
      reason: 'Release metadata does not contain an r2ObjectKey.',
    };
  }
  if (!bucket) {
    return {
      verified: false,
      r2ObjectKey,
      size: 0,
      etag: '',
      reason: 'R2 APK_BUCKET binding is not configured on this Worker.',
    };
  }

  const head = await bucket.head(r2ObjectKey);
  if (!head) {
    return {
      verified: false,
      r2ObjectKey,
      size: 0,
      etag: '',
      reason: `R2 APK object "${r2ObjectKey}" is missing from bucket storage.`,
    };
  }

  if (release.fileSize > 0 && head.size !== release.fileSize) {
    return {
      verified: false,
      r2ObjectKey,
      size: head.size,
      etag: head.etag,
      reason: `R2 APK object size (${head.size} bytes) does not match release fileSize (${release.fileSize} bytes).`,
    };
  }

  const headerObj = await bucket.get(r2ObjectKey, { range: { offset: 0, length: 4 } });
  if (!headerObj) {
    return {
      verified: false,
      r2ObjectKey,
      size: head.size,
      etag: head.etag,
      reason: 'Unable to read APK header magic bytes from R2.',
    };
  }
  const magicBytes = new Uint8Array(await headerObj.arrayBuffer());
  if (!isValidApkHeader(magicBytes)) {
    return {
      verified: false,
      r2ObjectKey,
      size: head.size,
      etag: head.etag,
      reason: 'R2 object does not start with valid APK ZIP magic bytes (PK\\x03\\x04).',
    };
  }

  return {
    verified: true,
    r2ObjectKey,
    size: head.size,
    etag: head.etag,
  };
}

/**
 * Resolves a public APK download for an R2-backed release without buffering the APK in Worker RAM:
 * 1. If `R2_PUBLIC_BASE_URL` is configured: returns HTTP 302 redirect to public R2 custom domain/URL.
 * 2. If R2 S3 presigning credentials are configured: returns HTTP 302 redirect to 15-min presigned R2 URL.
 * 3. Otherwise (e.g., local Wrangler dev / test mock): zero-copy streams directly from `APK_BUCKET`.
 */
export async function resolveR2DownloadResponse(params: {
  release: ReleaseMetadata;
  method: 'GET' | 'HEAD';
  env: Partial<WorkerEnv>;
  bucket: WorkerR2Bucket | null | undefined;
  headers: Headers;
  nowMs?: number;
}): Promise<Response> {
  const { release, method, env, bucket, headers } = params;
  const nowMs = params.nowMs ?? Date.now();
  const r2ObjectKey = typeof release.r2ObjectKey === 'string' ? release.r2ObjectKey.trim() : '';

  if (!r2ObjectKey) {
    throw new WorkerR2StorageError('Missing R2 object key on release.', 404, 'R2_OBJECT_MISSING');
  }

  const cleanVersion = (release.versionName || 'latest')
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '-');
  const outputFilename = `zoya-assistant-${cleanVersion}.apk`;
  const config = getR2StorageConfig(env, bucket);

  // Strategy 1: Public R2 domain/bucket base URL (zero egress through Worker, 302 redirect)
  if (config.publicBaseUrl) {
    const targetUrl = `${config.publicBaseUrl}/${awsEncodeS3Path(r2ObjectKey)}`;
    headers.set('Location', targetUrl);
    headers.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    headers.set('X-Content-Type-Options', 'nosniff');
    return new Response(null, { status: 302, headers });
  }

  // Strategy 2: Short-lived (15 min) AWS SigV4 presigned R2 GET/HEAD URL (302 redirect)
  if (config.presignConfigured) {
    const presigned = await createR2PresignedUrl({
      method,
      accountId: config.accountId,
      bucketName: release.r2BucketName || config.bucketName,
      objectKey: r2ObjectKey,
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
      expiresInSeconds: R2_PRESIGN_TTL_SECONDS,
      queryParams:
        method === 'GET'
          ? {
              'response-content-disposition': `attachment; filename="${outputFilename}"`,
              'response-content-type': 'application/vnd.android.package-archive',
            }
          : undefined,
      nowMs,
    });

    headers.set('Location', presigned.url);
    headers.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    headers.set('X-Content-Type-Options', 'nosniff');
    return new Response(null, { status: 302, headers });
  }

  // Strategy 3: Zero-copy R2 binding stream fallback (no arrayBuffer() buffering!)
  if (bucket) {
    if (method === 'HEAD') {
      const head = await bucket.head(r2ObjectKey);
      if (!head) {
        throw new WorkerR2StorageError(
          'APK file binary missing from R2 storage.',
          404,
          'R2_OBJECT_MISSING'
        );
      }
      headers.set('Content-Type', 'application/vnd.android.package-archive');
      headers.set('Content-Disposition', `attachment; filename="${outputFilename}"`);
      headers.set('Content-Length', String(head.size));
      headers.set('ETag', head.httpEtag || `"${head.etag}"`);
      headers.set('Cache-Control', 'public, max-age=3600');
      headers.set('X-Content-Type-Options', 'nosniff');
      return new Response(null, { status: 200, headers });
    }

    const obj = await bucket.get(r2ObjectKey);
    if (!obj) {
      throw new WorkerR2StorageError(
        'APK file binary missing from R2 storage.',
        404,
        'R2_OBJECT_MISSING'
      );
    }

    headers.set('Content-Type', 'application/vnd.android.package-archive');
    headers.set('Content-Disposition', `attachment; filename="${outputFilename}"`);
    headers.set('Content-Length', String(obj.size));
    headers.set('ETag', obj.httpEtag || `"${obj.etag}"`);
    headers.set('Cache-Control', 'public, max-age=3600');
    headers.set('X-Content-Type-Options', 'nosniff');
    return new Response(obj.body, { status: 200, headers });
  }

  throw new WorkerR2StorageError(
    'R2 APK download storage is not configured on this Worker.',
    503,
    'R2_STORAGE_NOT_CONFIGURED'
  );
}
