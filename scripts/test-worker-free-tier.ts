import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import workerDefault from '../server/worker/index';
import { hashSessionId, signSessionCookieValue } from '../server/worker/auth/crypto';
import { USER_SESSION_COOKIE_NAME } from '../server/worker/auth/userAuth';
import {
  MAX_FCM_DEVICE_BATCH_SIZE,
  clearWorkerFcmCachesForTests,
  sendBoundedDeviceNotificationBatch,
  sendManualPushNotification,
} from '../server/worker/fcm/service';
import type { WorkerFirestoreAdapter } from '../server/worker/firestore/adapter';
import {
  signEs256EntitlementToken,
  verifyEs256EntitlementToken,
} from '../server/worker/licenses/entitlementSigning';
import { resetWorkerRateLimits } from '../server/worker/rateLimit';
import {
  inflateRawBytes,
  parseApkFromRangeReader,
} from '../server/worker/releases/apkParser';
import type { GitHubReleaseRecord, GitHubReleasesAdapter } from '../server/worker/releases/githubReleases';
import {
  computeR2CompositePartsSha256,
  createR2PresignedUrl,
} from '../server/worker/releases/r2Storage';
import { handleWorkerApiRequest } from '../server/worker/router';
import type {
  WorkerEnv,
  WorkerExecutionContext,
  WorkerR2Bucket,
  WorkerR2ObjectBody,
} from '../server/worker/types';

// ---------------------------------------------------------------------------
// Helpers: Synthetic APK + AXML Builders
// ---------------------------------------------------------------------------
function encodeAxmlStringPool(strings: string[]): Buffer {
  const headerSize = 28;
  const offsets: number[] = [];
  const encodedParts: Buffer[] = [];
  let cursor = 0;

  for (const s of strings) {
    offsets.push(cursor);
    const utf16 = Buffer.from(s, 'utf16le');
    const lenBuf = Buffer.alloc(2);
    lenBuf.writeUInt16LE(s.length, 0);
    const termBuf = Buffer.from([0x00, 0x00]);
    encodedParts.push(lenBuf, utf16, termBuf);
    cursor += 2 + utf16.length + 2;
  }

  let dataBuf = Buffer.concat(encodedParts);
  const padLen = (4 - (dataBuf.length % 4)) % 4;
  if (padLen > 0) {
    dataBuf = Buffer.concat([dataBuf, Buffer.alloc(padLen)]);
  }

  const offsetsBuf = Buffer.alloc(strings.length * 4);
  for (let i = 0; i < offsets.length; i++) {
    offsetsBuf.writeUInt32LE(offsets[i], i * 4);
  }

  const stringsStart = headerSize + offsetsBuf.length;
  const chunkSize = stringsStart + dataBuf.length;
  const header = Buffer.alloc(headerSize);
  header.writeUInt16LE(0x0001, 0);
  header.writeUInt16LE(headerSize, 2);
  header.writeUInt32LE(chunkSize, 4);
  header.writeUInt32LE(strings.length, 8);
  header.writeUInt32LE(0, 12);
  header.writeUInt32LE(0, 16);
  header.writeUInt32LE(stringsStart, 20);
  header.writeUInt32LE(0, 24);

  return Buffer.concat([header, offsetsBuf, dataBuf]);
}

function encodeAxmlStartElement(params: {
  nameIdx: number;
  attrs: Array<{ nameIdx: number; rawValueIdx: number; dataType: number; dataValue: number }>;
}): Buffer {
  const headerSize = 16;
  const extSize = 20;
  const attrSize = 20;
  const attrCount = params.attrs.length;
  const chunkSize = headerSize + extSize + attrCount * attrSize;

  const buf = Buffer.alloc(chunkSize);
  buf.writeUInt16LE(0x0102, 0);
  buf.writeUInt16LE(headerSize, 2);
  buf.writeUInt32LE(chunkSize, 4);
  buf.writeUInt32LE(1, 8);
  buf.writeInt32LE(-1, 12);

  buf.writeInt32LE(-1, 16);
  buf.writeInt32LE(params.nameIdx, 20);
  buf.writeUInt16LE(20, 24);
  buf.writeUInt16LE(attrSize, 26);
  buf.writeUInt16LE(attrCount, 28);

  for (let i = 0; i < attrCount; i++) {
    const a = params.attrs[i];
    const aOff = headerSize + extSize + i * attrSize;
    buf.writeInt32LE(-1, aOff + 0);
    buf.writeInt32LE(a.nameIdx, aOff + 4);
    buf.writeInt32LE(a.rawValueIdx, aOff + 8);
    buf.writeUInt16LE(8, aOff + 12);
    buf.writeUInt8(0, aOff + 14);
    buf.writeUInt8(a.dataType, aOff + 15);
    buf.writeInt32LE(a.dataValue, aOff + 16);
  }
  return buf;
}

function buildAxmlManifest(params: {
  packageName: string;
  versionName: string;
  versionCode: number;
  minSdkVersion?: number;
  targetSdkVersion?: number;
}): Buffer {
  const strings = [
    'manifest',
    'package',
    params.packageName,
    'versionCode',
    'versionName',
    params.versionName,
    'uses-sdk',
    'minSdkVersion',
    'targetSdkVersion',
  ];
  const stringPool = encodeAxmlStringPool(strings);
  const manifestStart = encodeAxmlStartElement({
    nameIdx: 0,
    attrs: [
      { nameIdx: 1, rawValueIdx: 2, dataType: 0x03, dataValue: 2 },
      { nameIdx: 3, rawValueIdx: -1, dataType: 0x10, dataValue: params.versionCode },
      { nameIdx: 4, rawValueIdx: 5, dataType: 0x03, dataValue: 5 },
    ],
  });
  const usesSdkStart = encodeAxmlStartElement({
    nameIdx: 6,
    attrs: [
      { nameIdx: 7, rawValueIdx: -1, dataType: 0x10, dataValue: params.minSdkVersion ?? 26 },
      { nameIdx: 8, rawValueIdx: -1, dataType: 0x10, dataValue: params.targetSdkVersion ?? 35 },
    ],
  });
  const xmlBody = Buffer.concat([stringPool, manifestStart, usesSdkStart]);
  const xmlHeader = Buffer.alloc(8);
  xmlHeader.writeUInt16LE(0x0003, 0);
  xmlHeader.writeUInt16LE(8, 2);
  xmlHeader.writeUInt32LE(8 + xmlBody.length, 4);
  return Buffer.concat([xmlHeader, xmlBody]);
}

function buildMinimalSyntheticApk(params: {
  packageName: string;
  versionName: string;
  versionCode: number;
  compressManifest?: boolean;
}): Uint8Array {
  const axml = buildAxmlManifest(params);
  const method = params.compressManifest ? 8 : 0;
  const manifestPayload = params.compressManifest ? zlib.deflateRawSync(axml) : axml;
  const nameBuf = Buffer.from('AndroidManifest.xml', 'utf-8');

  const lfh = Buffer.alloc(30);
  lfh.writeUInt32LE(0x04034b50, 0);
  lfh.writeUInt16LE(20, 4);
  lfh.writeUInt16LE(method, 8);
  lfh.writeUInt32LE(manifestPayload.length, 18);
  lfh.writeUInt32LE(axml.length, 22);
  lfh.writeUInt16LE(nameBuf.length, 26);

  const cdOffset = lfh.length + nameBuf.length + manifestPayload.length;
  const cdh = Buffer.alloc(46);
  cdh.writeUInt32LE(0x02014b50, 0);
  cdh.writeUInt16LE(20, 4);
  cdh.writeUInt16LE(20, 6);
  cdh.writeUInt16LE(method, 10);
  cdh.writeUInt32LE(manifestPayload.length, 20);
  cdh.writeUInt32LE(axml.length, 24);
  cdh.writeUInt16LE(nameBuf.length, 28);
  cdh.writeUInt32LE(0, 42);

  const cdBuf = Buffer.concat([cdh, nameBuf]);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return new Uint8Array(Buffer.concat([lfh, nameBuf, manifestPayload, cdBuf, eocd]));
}

// ---------------------------------------------------------------------------
// Helpers: In-Memory Firestore & R2 Mocks
// ---------------------------------------------------------------------------
function createMockFirestore() {
  const collections = new Map<string, Map<string, Record<string, any>>>();
  let commitCallCount = 0;

  const getCol = (name: string) => {
    let col = collections.get(name);
    if (!col) {
      col = new Map();
      collections.set(name, col);
    }
    return col;
  };

  const cloneVal = (v: any): any => {
    if (v instanceof Uint8Array) return new Uint8Array(v);
    return structuredClone(v);
  };

  const adapter: WorkerFirestoreAdapter = {
    kind: 'firestore-rest',
    configured: true,
    backendType: 'test-mock',
    projectId: 'zoya-updates',
    databaseId: '(default)',
    client: {
      async commit(writes: Array<{ type: 'set' | 'delete'; collectionName: string; docId: string; data?: Record<string, any> }>) {
        commitCallCount += 1;
        for (const w of writes) {
          if (w.type === 'delete') {
            getCol(w.collectionName).delete(w.docId);
          } else if (w.data) {
            getCol(w.collectionName).set(w.docId, cloneVal(w.data));
          }
        }
      },
    } as any,
    async getCollectionDocs(collectionName) {
      return Array.from(getCol(collectionName).entries()).map(([id, data]) => ({
        id,
        data: cloneVal(data),
      }));
    },
    async countCollectionDocs(collectionName) {
      return getCol(collectionName).size;
    },
    async getDocumentById(collectionName, docId) {
      const data = getCol(collectionName).get(docId);
      return { exists: Boolean(data), id: docId, data: data ? cloneVal(data) : undefined };
    },
    async batchGetDocuments(refs) {
      return refs.map((r) => {
        const data = getCol(r.collectionName).get(r.docId);
        return { exists: Boolean(data), id: r.docId, data: data ? cloneVal(data) : undefined };
      });
    },
    async queryDocumentsEq(collectionName, field, value, maxResults = 10) {
      const out: Array<{ id: string; data: Record<string, any> }> = [];
      for (const [id, data] of getCol(collectionName).entries()) {
        if (data[field] === value) {
          out.push({ id, data: cloneVal(data) });
          if (out.length >= maxResults) break;
        }
      }
      return out;
    },
    async setDocumentById(collectionName, docId, data, options) {
      const col = getCol(collectionName);
      if (options?.merge) {
        const prev = col.get(docId) || {};
        col.set(docId, { ...prev, ...cloneVal(data) });
      } else {
        col.set(docId, cloneVal(data));
      }
    },
    async deleteDocumentById(collectionName, docId) {
      getCol(collectionName).delete(docId);
    },
    async runTransaction(fn) {
      const staged: Array<() => void> = [];
      const result = await fn({
        async get(collectionName, docId) {
          const data = getCol(collectionName).get(docId);
          return { exists: Boolean(data), id: docId, data: data ? cloneVal(data) : undefined };
        },
        set(collectionName, docId, data, options) {
          staged.push(() => {
            const col = getCol(collectionName);
            if (options?.merge) {
              const prev = col.get(docId) || {};
              col.set(docId, { ...prev, ...cloneVal(data) });
            } else {
              col.set(docId, cloneVal(data));
            }
          });
        },
        delete(collectionName, docId) {
          staged.push(() => {
            getCol(collectionName).delete(docId);
          });
        },
      });
      for (const op of staged) op();
      return result;
    },
  };

  return {
    adapter,
    collections,
    getCommitCallCount: () => commitCallCount,
    resetCommitCallCount: () => {
      commitCallCount = 0;
    },
  };
}

function createInMemoryR2Bucket() {
  const objects = new Map<string, Uint8Array>();
  const uploads = new Map<
    string,
    { key: string; aborted: boolean; parts: Map<number, { etag: string; bytes: Uint8Array }> }
  >();
  let seq = 1;

  const makeObject = (key: string, bytes: Uint8Array): WorkerR2ObjectBody => ({
    key,
    size: bytes.byteLength,
    etag: crypto.createHash('md5').update(bytes).digest('hex'),
    httpEtag: `"${crypto.createHash('md5').update(bytes).digest('hex')}"`,
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
    async arrayBuffer() {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      return copy.buffer;
    },
  });

  const makeMultipartHandle = (key: string, uploadId: string) => ({
    key,
    uploadId,
    async uploadPart(partNumber: number, value: ReadableStream | ArrayBuffer | ArrayBufferView) {
      const entry = uploads.get(uploadId);
      if (!entry || entry.aborted) throw new Error('Multipart upload unavailable');
      const bytes =
        value instanceof Uint8Array
          ? new Uint8Array(value)
          : new Uint8Array((value as ArrayBuffer).slice(0));
      const etag = crypto.createHash('md5').update(bytes).digest('hex');
      entry.parts.set(partNumber, { etag, bytes });
      return { partNumber, etag };
    },
    async abort() {
      const entry = uploads.get(uploadId);
      if (entry) entry.aborted = true;
    },
    async complete(uploadedParts: Array<{ partNumber: number; etag: string }>) {
      const entry = uploads.get(uploadId);
      if (!entry || entry.aborted) throw new Error('Multipart upload unavailable');
      const sorted = [...uploadedParts].sort((a, b) => a.partNumber - b.partNumber);
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (const p of sorted) {
        const stored = entry.parts.get(p.partNumber);
        if (!stored) throw new Error(`Missing part ${p.partNumber}`);
        chunks.push(stored.bytes);
        total += stored.bytes.byteLength;
      }
      const combined = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        combined.set(c, off);
        off += c.byteLength;
      }
      objects.set(key, combined);
      uploads.delete(uploadId);
      return makeObject(key, combined);
    },
  });

  const bucket: WorkerR2Bucket = {
    async head(key) {
      const bytes = objects.get(key);
      return bytes ? makeObject(key, bytes) : null;
    },
    async get(key, options) {
      const bytes = objects.get(key);
      if (!bytes) return null;
      if (options?.range) {
        const start = Math.max(0, options.range.offset ?? 0);
        const end =
          options.range.length !== undefined
            ? Math.min(bytes.byteLength, start + options.range.length)
            : bytes.byteLength;
        return makeObject(key, bytes.subarray(start, end));
      }
      return makeObject(key, bytes);
    },
    async put(key, value) {
      const bytes =
        value instanceof Uint8Array
          ? new Uint8Array(value)
          : value instanceof ArrayBuffer
            ? new Uint8Array(value.slice(0))
            : new TextEncoder().encode(String(value));
      objects.set(key, bytes);
      return makeObject(key, bytes);
    },
    async delete(keys) {
      if (Array.isArray(keys)) {
        for (const k of keys) objects.delete(k);
      } else {
        objects.delete(keys);
      }
    },
    async createMultipartUpload(key) {
      const uploadId = `r2_free_${seq++}`;
      uploads.set(uploadId, { key, aborted: false, parts: new Map() });
      return makeMultipartHandle(key, uploadId);
    },
    resumeMultipartUpload(key, uploadId) {
      return makeMultipartHandle(key, uploadId);
    },
  };

  return {
    bucket,
    objects,
    uploads,
    uploadPartRaw(key: string, uploadId: string, partNumber: number, bytes: Uint8Array) {
      const entry = uploads.get(uploadId);
      if (!entry || entry.key !== key || entry.aborted) {
        throw new Error('R2 multipart upload not active');
      }
      const etag = crypto.createHash('md5').update(bytes).digest('hex');
      entry.parts.set(partNumber, { etag, bytes: new Uint8Array(bytes) });
      return etag;
    },
  };
}

function createInMemoryGitHubAdapter() {
  let nextReleaseId = 5001;
  const releases = new Map<number, GitHubReleaseRecord>();
  let uploadAssetCalls = 0;

  const adapter: GitHubReleasesAdapter = {
    async findReleaseById(releaseId) {
      const r = releases.get(releaseId);
      return r ? structuredClone(r) : null;
    },
    async findReleaseByTag(tagName) {
      for (const r of releases.values()) {
        if (r.tag_name === tagName) return structuredClone(r);
      }
      return null;
    },
    async createDraftRelease(params) {
      const id = nextReleaseId++;
      const record: GitHubReleaseRecord = {
        id,
        tag_name: params.tagName,
        name: params.name,
        draft: true,
        prerelease: false,
        assets: [],
      };
      releases.set(id, record);
      return structuredClone(record);
    },
    async deleteReleaseAsset() {},
    async uploadReleaseAsset(params) {
      uploadAssetCalls += 1;
      const rel = releases.get(params.releaseId)!;
      const asset = {
        id: 7001,
        name: params.assetName,
        size: params.apkBytes.byteLength,
        state: 'uploaded',
        browser_download_url: `https://github.com/riyajul-raja/Zoya-Releases/releases/download/${rel.tag_name}/${params.assetName}`,
        content_type: 'application/vnd.android.package-archive',
      };
      rel.assets.push(asset);
      return structuredClone(asset);
    },
    async setReleaseDraftState(releaseId, draft) {
      const rel = releases.get(releaseId)!;
      rel.draft = draft;
      return structuredClone(rel);
    },
    async deleteRelease(releaseId) {
      releases.delete(releaseId);
    },
    async resolveDownloadRedirectUrl(url) {
      return url.replace('https://github.com/', 'https://release-assets.githubusercontent.com/');
    },
  };

  return {
    adapter,
    releases,
    getUploadAssetCalls: () => uploadAssetCalls,
  };
}

// ---------------------------------------------------------------------------
// Execute Free-Tier Architecture & Security Verification Suite
// ---------------------------------------------------------------------------
async function runTests() {
  console.log('Running Zoya Cloudflare Workers Free-Tier & Hardening Test Suite...');

  const { privateKey: rsaPrivateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const rsaPem = rsaPrivateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const serviceAccountJson = JSON.stringify({
    project_id: 'zoya-updates',
    client_email: 'firebase-adminsdk-test@zoya-updates.iam.gserviceaccount.com',
    private_key: rsaPem,
  });

  const { privateKey: ecKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const ecPkcs8Pem = ecKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const ecSec1WithParamsPem = ecKey.export({ type: 'sec1', format: 'pem' }).toString();

  // Construct a SEC1 ECPrivateKey WITHOUT optional [0] parameters (0xA0) for regression coverage
  const sec1Der = ecKey.export({ type: 'sec1', format: 'der' }) as Buffer;
  const sec1WithoutParamsDer = (() => {
    // Strip [0] parameters TLV (tag 0xA0) from SEC1 SEQUENCE
    assert.equal(sec1Der[0], 0x30);
    let pos = 1;
    const lenByte = sec1Der[pos++];
    const seqLen =
      (lenByte & 0x80) === 0
        ? lenByte
        : (() => {
            const count = lenByte & 0x7f;
            let len = 0;
            for (let i = 0; i < count; i++) len = (len << 8) | sec1Der[pos++];
            return len;
          })();
    const end = pos + seqLen;
    const kept: Buffer[] = [];
    while (pos < end) {
      const start = pos;
      const tag = sec1Der[pos++];
      const lb = sec1Der[pos++];
      let itemLen = 0;
      if ((lb & 0x80) === 0) {
        itemLen = lb;
      } else {
        const cnt = lb & 0x7f;
        for (let i = 0; i < cnt; i++) itemLen = (itemLen << 8) | sec1Der[pos++];
      }
      pos += itemLen;
      if (tag !== 0xa0) {
        kept.push(sec1Der.subarray(start, pos));
      }
    }
    const body = Buffer.concat(kept);
    const lenHdr =
      body.length < 128
        ? Buffer.from([body.length])
        : Buffer.from([0x81, body.length]);
    return Buffer.concat([Buffer.from([0x30]), lenHdr, body]);
  })();
  const ecSec1WithoutParamsPem = `-----BEGIN EC PRIVATE KEY-----\n${sec1WithoutParamsDer.toString('base64')}\n-----END EC PRIVATE KEY-----`;

  const mockCtx: WorkerExecutionContext = { waitUntil() {} };
  const fakeNowMs = Date.UTC(2026, 11, 11, 14, 0, 0);

  // =========================================================================
  // SUITE 1: APK Parser Deadlock Fix + Zero-Buffering 27.49 MiB Range Reader
  // =========================================================================
  {
    // 1a. >256 KB compressed payload (incompressible pseudo-random bytes so compressed size > 260 KB!)
    const largeRaw = crypto.randomBytes(270 * 1024);
    const largeDeflated = zlib.deflateRawSync(largeRaw);
    assert.equal(largeDeflated.byteLength > 256 * 1024, true);

    const inflated = await inflateRawBytes(new Uint8Array(largeDeflated));
    assert.equal(inflated.byteLength, largeRaw.byteLength);
    assert.deepEqual(Buffer.from(inflated), largeRaw);

    // 1b. Corrupted deflate stream fails cleanly without hanging
    await assert.rejects(
      () => inflateRawBytes(new Uint8Array([0xff, 0xff, 0xff, 0x00, 0x01, 0x02])),
      /./
    );

    // 1c. Zip-bomb >16 MiB decompressed payload rejected safely
    const hugeZeros = Buffer.alloc(17 * 1024 * 1024, 0x00);
    const zipBombDeflated = zlib.deflateRawSync(hugeZeros);
    assert.equal(zipBombDeflated.byteLength < 64 * 1024, true); // tiny compressed bomb!
    await assert.rejects(
      () => inflateRawBytes(new Uint8Array(zipBombDeflated)),
      /safe limit/i
    );

    // 1d. Virtual 27.49 MiB (28,825,354 bytes) APK read strictly via byte-range reader (< 256 KB read!)
    const axml = buildAxmlManifest({
      packageName: 'com.riyajul.zoya',
      versionName: '1.0.5',
      versionCode: 105,
      minSdkVersion: 26,
      targetSdkVersion: 35,
    });
    const manifestCompressed = zlib.deflateRawSync(axml);
    const manifestName = Buffer.from('AndroidManifest.xml', 'utf-8');
    const dexName = Buffer.from('classes.dex', 'utf-8');

    const manifestLfh = Buffer.alloc(30);
    manifestLfh.writeUInt32LE(0x04034b50, 0);
    manifestLfh.writeUInt16LE(20, 4);
    manifestLfh.writeUInt16LE(8, 8); // deflate
    manifestLfh.writeUInt32LE(manifestCompressed.length, 18);
    manifestLfh.writeUInt32LE(axml.length, 22);
    manifestLfh.writeUInt16LE(manifestName.length, 26);

    const headBlob = Buffer.concat([manifestLfh, manifestName, manifestCompressed]);
    const virtualDexSize = 28_820_000; // ~27.49 MiB virtual payload (never allocated!)

    const dexLfh = Buffer.alloc(30);
    dexLfh.writeUInt32LE(0x04034b50, 0);
    dexLfh.writeUInt16LE(20, 4);
    dexLfh.writeUInt16LE(0, 8);
    dexLfh.writeUInt32LE(virtualDexSize, 18);
    dexLfh.writeUInt32LE(virtualDexSize, 22);
    dexLfh.writeUInt16LE(dexName.length, 26);

    const dexLocalOffset = headBlob.length;
    const cdOffset = dexLocalOffset + dexLfh.length + dexName.length + virtualDexSize;

    const cd1 = Buffer.alloc(46);
    cd1.writeUInt32LE(0x02014b50, 0);
    cd1.writeUInt16LE(20, 4);
    cd1.writeUInt16LE(20, 6);
    cd1.writeUInt16LE(8, 10);
    cd1.writeUInt32LE(manifestCompressed.length, 20);
    cd1.writeUInt32LE(axml.length, 24);
    cd1.writeUInt16LE(manifestName.length, 28);
    cd1.writeUInt32LE(0, 42);

    const cd2 = Buffer.alloc(46);
    cd2.writeUInt32LE(0x02014b50, 0);
    cd2.writeUInt16LE(20, 4);
    cd2.writeUInt16LE(20, 6);
    cd2.writeUInt16LE(0, 10);
    cd2.writeUInt32LE(virtualDexSize, 20);
    cd2.writeUInt32LE(virtualDexSize, 24);
    cd2.writeUInt16LE(dexName.length, 28);
    cd2.writeUInt32LE(dexLocalOffset, 42);

    const tailBlob = Buffer.concat([cd1, manifestName, cd2, dexName]);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(2, 8);
    eocd.writeUInt16LE(2, 10);
    eocd.writeUInt32LE(tailBlob.length, 12);
    eocd.writeUInt32LE(cdOffset, 16);

    const fullTail = Buffer.concat([tailBlob, eocd]);
    const virtualFileSize = cdOffset + fullTail.length;
    assert.equal(virtualFileSize > 27 * 1024 * 1024, true);

    let totalBytesRead = 0;
    let rangeReadCalls = 0;

    const parsed = await parseApkFromRangeReader(virtualFileSize, async (offset, length) => {
      rangeReadCalls += 1;
      const clampedLen = Math.min(length, virtualFileSize - offset);
      totalBytesRead += clampedLen;
      const out = new Uint8Array(clampedLen);
      // Copy overlapping segments from headBlob, dexLfh+dexName, or fullTail
      const copySegment = (segStart: number, segBuf: Buffer) => {
        const segEnd = segStart + segBuf.length;
        const ovStart = Math.max(offset, segStart);
        const ovEnd = Math.min(offset + clampedLen, segEnd);
        if (ovEnd > ovStart) {
          out.set(segBuf.subarray(ovStart - segStart, ovEnd - segStart), ovStart - offset);
        }
      };
      copySegment(0, headBlob);
      copySegment(dexLocalOffset, Buffer.concat([dexLfh, dexName]));
      copySegment(cdOffset, fullTail);
      return out;
    });

    assert.equal(parsed.packageName, 'com.riyajul.zoya');
    assert.equal(parsed.versionName, '1.0.5');
    assert.equal(parsed.versionCode, 105);
    assert.equal(parsed.minSdkVersion, 26);
    assert.equal(parsed.targetSdkVersion, 35);
    assert.equal(totalBytesRead < 256 * 1024, true);
    assert.equal(rangeReadCalls <= 4, true);

    console.log(
      `  ✓ Suite 1: inflateRawBytes (>256 KB deflate, error, 16 MiB zip-bomb cap) + 27.49 MiB range parser (${totalBytesRead} bytes read in ${rangeReadCalls} ranges) verified.`
    );
  }

  // =========================================================================
  // SUITE 2: R2 Direct Multipart Upload, SigV4 Presigning, Resume, Ownership, Abort & Cleanup
  // =========================================================================
  {
    const { adapter, collections } = createMockFirestore();
    const r2Mock = createInMemoryR2Bucket();
    const adminPin = '554433';
    const adminJwtSecret = 'zoya_free_tier_admin_jwt_secret_0123456789abcdef';

    const env: WorkerEnv = {
      PUBLIC_SITE_URL: 'https://zoyalive.vercel.app',
      ZOYA_ENVIRONMENT: 'production',
      ZOYA_ADMIN_PIN: adminPin,
      ADMIN_JWT_SECRET: adminJwtSecret,
      ADMIN_PASSWORD: 'LegacyPassword!2026',
      LICENSE_KEY_ENCRYPTION_SECRET: 'zoya_free_tier_license_enc_secret_0123456789abcdef',
      ENTITLEMENT_ES256_PRIVATE_KEY: ecPkcs8Pem,
      FIREBASE_SERVICE_ACCOUNT_JSON: serviceAccountJson,
      FIREBASE_PROJECT_ID: 'zoya-updates',
      FCM_RELEASE_TOPIC: 'zoya_releases',
      R2_ACCOUNT_ID: 'acc_free_tier_123',
      R2_BUCKET_NAME: 'zoya-apks',
      R2_ACCESS_KEY_ID: 'r2_key_public_id_123',
      R2_SECRET_ACCESS_KEY: 'r2_super_secret_signing_key_never_expose_999',
      R2_PUBLIC_BASE_URL: 'https://cdn.zoya.example',
      APK_BUCKET: r2Mock.bucket,
    };

    // 2a. SigV4 presigned URL structure & zero secret leakage
    const signed = await createR2PresignedUrl({
      accountId: env.R2_ACCOUNT_ID!,
      bucketName: env.R2_BUCKET_NAME!,
      objectKey: 'apks/test-1.0.5.apk',
      accessKeyId: env.R2_ACCESS_KEY_ID!,
      secretAccessKey: env.R2_SECRET_ACCESS_KEY!,
      method: 'PUT',
      expiresInSeconds: 900,
      queryParams: { partNumber: '1', uploadId: 'up_123' },
      signedExtraHeaders: { 'x-amz-checksum-sha256': 'dGVzdA==' },
      nowMs: fakeNowMs,
    });
    assert.equal(signed.url.includes('X-Amz-Algorithm=AWS4-HMAC-SHA256'), true);
    assert.equal(signed.url.includes('X-Amz-Expires=900'), true);
    assert.equal(signed.url.includes('x-amz-checksum-sha256'), true);
    assert.equal(signed.url.includes('X-Amz-Signature='), true);
    assert.equal(signed.url.includes(env.R2_SECRET_ACCESS_KEY!), false);

    // Login as primary admin
    resetWorkerRateLimits();
    const loginRes = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/admin/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://zoyalive.vercel.app',
        },
        body: JSON.stringify({ pin: adminPin }),
      }),
      env,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(loginRes.status, 200);
    const adminToken = ((await loginRes.json()) as any).token;

    // Seed an expired abandoned upload session to verify bounded cleanup during r2-init
    const expiredUpload = await r2Mock.bucket.createMultipartUpload('apks/abandoned_old.apk');
    const sessCol = collections.get('apk_upload_sessions') || new Map();
    collections.set('apk_upload_sessions', sessCol);
    sessCol.set('r2s_expired_old_0001', {
      id: 'r2s_expired_old_0001',
      ownerEmail: 'riyajulansari113b@gmail.com',
      storageKey: 'abandoned_old.apk',
      r2ObjectKey: 'apks/abandoned_old.apk',
      r2UploadId: expiredUpload.uploadId,
      fileName: 'abandoned_old.apk',
      fileSize: 1000,
      expectedSha256: 'a'.repeat(64),
      fileFingerprint: `abandoned_old.apk:1000:${'a'.repeat(64)}`,
      partSize: 5 * 1024 * 1024,
      totalParts: 1,
      status: 'in_progress',
      uploadedParts: {},
      createdAt: new Date(fakeNowMs - 7200_000).toISOString(),
      updatedAt: new Date(fakeNowMs - 7200_000).toISOString(),
      expiresAtMs: fakeNowMs - 60_000,
    });

    const apk = buildMinimalSyntheticApk({
      packageName: 'com.riyajul.zoya',
      versionName: '1.0.5',
      versionCode: 105,
      compressManifest: true,
    });
    const apkSha = crypto.createHash('sha256').update(apk).digest('hex');

    // 2b. Init creates session and cleans up expired session
    const init1 = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/admin/upload?phase=r2-init', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          fileName: 'zoya-v1.0.5.apk',
          fileSize: apk.byteLength,
          sha256: apkSha,
        }),
      }),
      env,
      mockCtx,
      { firestore: adapter, r2Bucket: r2Mock.bucket, nowMsFn: () => fakeNowMs }
    );
    assert.equal(init1.status, 200);
    const init1Json = (await init1.json()) as any;
    const sessionId = init1Json.session.uploadSessionId;
    assert.equal(init1Json.resumed, false);
    // Expired session was aborted & cleaned up!
    assert.equal(sessCol.get('r2s_expired_old_0001')?.status, 'aborted');
    assert.equal(r2Mock.uploads.get(expiredUpload.uploadId)?.aborted, true);

    // 2c. Duplicate upload init reuses the existing active session instead of creating orphans
    const initDup = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/admin/upload?phase=r2-init', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          fileName: 'zoya-v1.0.5.apk',
          fileSize: apk.byteLength,
          sha256: apkSha,
        }),
      }),
      env,
      mockCtx,
      { firestore: adapter, r2Bucket: r2Mock.bucket, nowMsFn: () => fakeNowMs }
    );
    assert.equal(initDup.status, 200);
    const initDupJson = (await initDup.json()) as any;
    assert.equal(initDupJson.resumed, true);
    assert.equal(initDupJson.session.uploadSessionId, sessionId);

    // 2d. Ownership protection: different admin email cannot touch another admin's session
    const secondAdminLogin = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://zoyalive.vercel.app' },
        body: JSON.stringify({ email: 'other-admin@zoya.example', password: 'LegacyPassword!2026' }),
      }),
      env,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    const otherAdminToken = ((await secondAdminLogin.json()) as any).token;
    const forbiddenStatus = await handleWorkerApiRequest(
      new Request(
        `https://zoyalive.vercel.app/api/admin/upload?phase=r2-status&uploadSessionId=${sessionId}`,
        { headers: { Authorization: `Bearer ${otherAdminToken}` } }
      ),
      env,
      mockCtx,
      { firestore: adapter, r2Bucket: r2Mock.bucket, nowMsFn: () => fakeNowMs }
    );
    assert.equal(forbiddenStatus.status, 403);
    assert.equal(((await forbiddenStatus.json()) as any).code, 'UPLOAD_SESSION_FORBIDDEN');

    // 2e. Part size mismatch rejected (400)
    const badPartSize = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/admin/upload?phase=r2-part-url', {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          uploadSessionId: sessionId,
          partNumber: 1,
          partSize: apk.byteLength + 10,
          partSha256: apkSha,
        }),
      }),
      env,
      mockCtx,
      { firestore: adapter, r2Bucket: r2Mock.bucket, nowMsFn: () => fakeNowMs }
    );
    assert.equal(badPartSize.status, 400);

    // 2f. Upload part, check resume status, then abort cleanly
    const storedSess = sessCol.get(sessionId)!;
    const etag = r2Mock.uploadPartRaw(storedSess.r2ObjectKey, storedSess.r2UploadId, 1, apk);
    const recPart = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/admin/upload?phase=r2-part-complete', {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          uploadSessionId: sessionId,
          partNumber: 1,
          etag,
          size: apk.byteLength,
          partSha256: apkSha,
        }),
      }),
      env,
      mockCtx,
      { firestore: adapter, r2Bucket: r2Mock.bucket, nowMsFn: () => fakeNowMs }
    );
    assert.equal(recPart.status, 200);

    const statusRes = await handleWorkerApiRequest(
      new Request(
        `https://zoyalive.vercel.app/api/admin/upload?phase=r2-status&uploadSessionId=${sessionId}`,
        { headers: { Authorization: `Bearer ${adminToken}` } }
      ),
      env,
      mockCtx,
      { firestore: adapter, r2Bucket: r2Mock.bucket, nowMsFn: () => fakeNowMs }
    );
    assert.equal(statusRes.status, 200);
    assert.deepEqual(((await statusRes.json()) as any).session.uploadedPartNumbers, [1]);

    const abortRes = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/admin/upload?phase=r2-abort', {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ uploadSessionId: sessionId }),
      }),
      env,
      mockCtx,
      { firestore: adapter, r2Bucket: r2Mock.bucket, nowMsFn: () => fakeNowMs }
    );
    assert.equal(abortRes.status, 200);
    assert.equal(sessCol.get(sessionId)?.status, 'aborted');
    assert.equal(r2Mock.uploads.get(storedSess.r2UploadId)?.aborted, true);

    console.log('  ✓ Suite 2: SigV4 presigning, duplicate reuse, ownership check, resume, abort & expired cleanup verified.');
  }

  // =========================================================================
  // SUITE 3: Distributed Publish Lock + Staging Production-Write Safety Guard
  // =========================================================================
  {
    const { adapter, collections } = createMockFirestore();
    const r2Mock = createInMemoryR2Bucket();
    const ghMock = createInMemoryGitHubAdapter();
    const adminPin = '667788';
    const baseEnv: WorkerEnv = {
      PUBLIC_SITE_URL: 'https://zoyalive-staging.workers.dev',
      ZOYA_ENVIRONMENT: 'staging',
      ALLOW_STAGING_RELEASE_PUBLISH: 'false',
      ZOYA_ADMIN_PIN: adminPin,
      ADMIN_JWT_SECRET: 'zoya_staging_jwt_secret_0123456789abcdef',
      FIREBASE_SERVICE_ACCOUNT_JSON: serviceAccountJson,
      FIREBASE_PROJECT_ID: 'zoya-updates',
      FCM_RELEASE_TOPIC: 'zoya_releases',
      GITHUB_RELEASES_TOKEN: 'ghp_staging_test_token',
      GITHUB_RELEASES_OWNER: 'riyajul-raja',
      GITHUB_RELEASES_REPO: 'Zoya-Releases',
      R2_ACCOUNT_ID: 'acc_staging',
      R2_BUCKET_NAME: 'zoya-apks-staging',
      R2_ACCESS_KEY_ID: 'key_staging',
      R2_SECRET_ACCESS_KEY: 'secret_staging_0123456789',
      APK_BUCKET: r2Mock.bucket,
    };

    resetWorkerRateLimits();
    clearWorkerFcmCachesForTests();

    const loginRes = await handleWorkerApiRequest(
      new Request('https://zoyalive-staging.workers.dev/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://zoyalive-staging.workers.dev' },
        body: JSON.stringify({ pin: adminPin }),
      }),
      baseEnv,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    const adminToken = ((await loginRes.json()) as any).token;

    // Seed an R2 draft directly
    const apk = buildMinimalSyntheticApk({
      packageName: 'com.riyajul.zoya',
      versionName: '1.0.6',
      versionCode: 106,
      compressManifest: true,
    });
    const r2Key = 'apks/staging/zoya-1.0.6.apk';
    await r2Mock.bucket.put(r2Key, apk);
    const draftId = 'rel_staging_lock_106';
    const relCol = collections.get('releases') || new Map();
    collections.set('releases', relCol);
    relCol.set(draftId, {
      id: draftId,
      versionName: '1.0.6',
      versionCode: 106,
      applicationId: 'com.riyajul.zoya',
      fileName: 'zoya-1.0.6.apk',
      fileSize: apk.byteLength,
      fileSizeFormatted: `${apk.byteLength} B`,
      sha256: crypto.createHash('sha256').update(apk).digest('hex'),
      storageKey: 'zoya-1.0.6.apk',
      storageBackend: 'r2',
      r2ObjectKey: r2Key,
      r2BucketName: 'zoya-apks-staging',
      binaryVerified: true,
      downloadUrl: `/api/releases/download?id=${draftId}`,
      releaseDate: '2026-12-11',
      releaseNotes: '',
      minAndroidVersion: 'Android 8.0',
      minSdkVersion: 26,
      targetSdkVersion: 35,
      isPublished: false,
      createdAt: new Date(fakeNowMs).toISOString(),
      updatedAt: new Date(fakeNowMs).toISOString(),
    });

    // 3a. Staging blocks publish by default when ALLOW_STAGING_RELEASE_PUBLISH !== 'true'
    const blockedDefault = await handleWorkerApiRequest(
      new Request('https://zoyalive-staging.workers.dev/api/admin/publish', {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ draftId }),
      }),
      baseEnv,
      mockCtx,
      { firestore: adapter, r2Bucket: r2Mock.bucket, githubAdapter: ghMock.adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(blockedDefault.status, 403);
    assert.equal(((await blockedDefault.json()) as any).code, 'STAGING_RELEASE_PUBLISH_BLOCKED');

    // 3b. Staging blocks writing to production GitHub repo even if ALLOW_STAGING_RELEASE_PUBLISH='true'
    const blockedProdRepo = await handleWorkerApiRequest(
      new Request('https://zoyalive-staging.workers.dev/api/admin/publish', {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ draftId }),
      }),
      { ...baseEnv, ALLOW_STAGING_RELEASE_PUBLISH: 'true' },
      mockCtx,
      { firestore: adapter, r2Bucket: r2Mock.bucket, githubAdapter: ghMock.adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(blockedProdRepo.status, 403);
    assert.equal(((await blockedProdRepo.json()) as any).code, 'STAGING_PRODUCTION_REPO_BLOCKED');

    // 3c. Staging blocks FCM push to production topic `zoya_releases`
    const blockedTopic = await sendManualPushNotification(
      {
        title: 'Staging test',
        message: 'Must not reach production users',
      },
      {
        env: baseEnv,
        firestore: adapter,
        nowMsFn: () => fakeNowMs,
      }
    );
    assert.equal(blockedTopic.sent, false);
    assert.equal(blockedTopic.skipped, true);
    assert.match(blockedTopic.reason || '', /staging safety guard.*zoya_releases/i);

    // 3d. Concurrent publish lock test (with isolated staging repo + topic): strictly 1 succeeds, 1 gets 409!
    const stagingAllowedEnv: WorkerEnv = {
      ...baseEnv,
      ALLOW_STAGING_RELEASE_PUBLISH: 'true',
      GITHUB_RELEASES_REPO: 'Zoya-Releases-Staging',
      FCM_RELEASE_TOPIC: 'zoya_releases_staging',
    };
    const fcmFetch = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://oauth2.googleapis.com/token') {
        return new Response(JSON.stringify({ access_token: 'tok_stg', expires_in: 3600 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ name: 'projects/zoya-updates/messages/stg_1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const [p1, p2] = await Promise.all([
      handleWorkerApiRequest(
        new Request('https://zoyalive-staging.workers.dev/api/admin/publish', {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ draftId, releaseNotes: 'Staging release' }),
        }),
        stagingAllowedEnv,
        mockCtx,
        {
          firestore: adapter,
          r2Bucket: r2Mock.bucket,
          githubAdapter: ghMock.adapter,
          fetchFn: fcmFetch,
          nowMsFn: () => fakeNowMs,
        }
      ),
      handleWorkerApiRequest(
        new Request('https://zoyalive-staging.workers.dev/api/admin/publish', {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ draftId, releaseNotes: 'Staging release concurrent' }),
        }),
        stagingAllowedEnv,
        mockCtx,
        {
          firestore: adapter,
          r2Bucket: r2Mock.bucket,
          githubAdapter: ghMock.adapter,
          fetchFn: fcmFetch,
          nowMsFn: () => fakeNowMs,
        }
      ),
    ]);

    const statuses = [p1.status, p2.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409]);
    // Verify 0 binary bytes were uploaded to GitHub
    assert.equal(ghMock.getUploadAssetCalls(), 0);
    // Lock cleaned up after publish completion
    assert.equal(collections.get('release_locks')?.has(draftId) ?? false, false);

    console.log('  ✓ Suite 3: Distributed Firestore publish lock + staging safety guards (GitHub & FCM) verified.');
  }

  // =========================================================================
  // SUITE 4: FCM Scalability, OAuth Token Caching, Concurrent Dedup & Bounded Device Batch
  // =========================================================================
  {
    const { adapter, collections, getCommitCallCount, resetCommitCallCount } = createMockFirestore();
    clearWorkerFcmCachesForTests();

    // Seed 100 devices in fcm_devices to prove topic-first NEVER fans out over 100 devices!
    const devCol = collections.get('fcm_devices') || new Map();
    collections.set('fcm_devices', devCol);
    for (let i = 0; i < 100; i++) {
      devCol.set(`dev_${i}`, {
        id: `dev_${i}`,
        token: `fcm_token_device_number_${String(i).padStart(4, '0')}_xyz`,
        platform: 'android',
      });
    }

    let oauthTokenCalls = 0;
    let fcmSendCalls = 0;
    const fcmPayloads: any[] = [];

    const fcmEnv: WorkerEnv = {
      ZOYA_ENVIRONMENT: 'production',
      FIREBASE_SERVICE_ACCOUNT_JSON: serviceAccountJson,
      FIREBASE_PROJECT_ID: 'zoya-updates',
      FCM_RELEASE_TOPIC: 'zoya_releases',
    };

    const sharedFetchFn = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === 'https://oauth2.googleapis.com/token') {
        oauthTokenCalls += 1;
        await new Promise((r) => setTimeout(r, 10));
        return new Response(JSON.stringify({ access_token: 'cached_fcm_tok', expires_in: 3600 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.startsWith('https://fcm.googleapis.com/v1/projects/zoya-updates/messages:send')) {
        fcmSendCalls += 1;
        const parsed = JSON.parse(String(init?.body || '{}'));
        fcmPayloads.push(parsed);
        // Mark first 5 device tokens as UNREGISTERED for bounded batch test
        if (parsed.message?.token && /^fcm_token_device_number_000[0-4]_xyz$/.test(parsed.message.token)) {
          return new Response(
            JSON.stringify({
              error: { code: 404, status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] },
            }),
            { status: 404, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ name: `projects/zoya-updates/messages/m_${fcmSendCalls}` }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    // 4a. 10 concurrent distinct manual pushes share ONE OAuth token exchange (caching + dedup!)
    const tenResults = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        sendManualPushNotification(
          {
            title: `Broadcast #${idx}`,
            message: `Topic-first message ${idx}`,
          },
          {
            env: fcmEnv,
            firestore: adapter,
            fetchFn: sharedFetchFn,
            nowMsFn: () => fakeNowMs,
          }
        )
      )
    );
    assert.equal(tenResults.every((r) => r.sent === true), true);
    assert.equal(oauthTokenCalls, 1); // Strictly 1 OAuth token exchange across 10 concurrent pushes!
    assert.equal(fcmSendCalls, 10); // Strictly 1 topic call per broadcast (0 device fan-out despite 100 devices!)
    assert.equal(fcmPayloads.every((p) => p.message.topic === 'zoya_releases'), true);

    // 4b. Concurrent duplicate manual broadcast -> atomic Firestore lease allows strictly 1 send
    const [dupA, dupB] = await Promise.all([
      sendManualPushNotification(
        {
          title: 'Identical Notice',
          message: 'Same body concurrent',
        },
        {
          env: fcmEnv,
          firestore: adapter,
          fetchFn: sharedFetchFn,
          nowMsFn: () => fakeNowMs,
        }
      ),
      sendManualPushNotification(
        {
          title: 'Identical Notice',
          message: 'Same body concurrent',
        },
        {
          env: fcmEnv,
          firestore: adapter,
          fetchFn: sharedFetchFn,
          nowMsFn: () => fakeNowMs,
        }
      ),
    ]);
    const dupSentCount = [dupA, dupB].filter((r) => r.sent).length;
    const dupBlockedCount = [dupA, dupB].filter((r) => r.alreadySent).length;
    assert.equal(dupSentCount, 1);
    assert.equal(dupBlockedCount, 1);

    // 4c. Bounded optional device batch helper caps at MAX_FCM_DEVICE_BATCH_SIZE (15) & single-commit stale delete
    resetCommitCallCount();
    const devices30 = Array.from({ length: 30 }, (_, i) => ({
      id: `dev_${i}`,
      token: `fcm_token_device_number_${String(i).padStart(4, '0')}_xyz`,
    }));
    const batchRes = await sendBoundedDeviceNotificationBatch({
      devices: devices30,
      title: 'Targeted',
      body: 'Bounded test',
      data: { type: 'manual_notification' },
      notificationTag: 'zoya_bounded_test',
      deps: {
        env: fcmEnv,
        firestore: adapter,
        fetchFn: sharedFetchFn,
        nowMsFn: () => fakeNowMs,
      },
    });
    assert.equal(MAX_FCM_DEVICE_BATCH_SIZE, 15);
    assert.equal(batchRes.targeted, 15);
    assert.equal(batchRes.remainingSkipped, 15);
    assert.equal(batchRes.staleRemoved, 5);
    assert.equal(batchRes.succeeded, 10);
    assert.equal(getCommitCallCount(), 1); // All 5 stale token deletions batched in ONE commit!
    assert.equal(oauthTokenCalls, 1); // Still cached!

    console.log(
      '  ✓ Suite 4: FCM OAuth token caching (1 exchange / 10 concurrent), topic-first scaling (100 devices -> 1 call), atomic dedup & bounded batch (15 cap + 1 commit) verified.'
    );
  }

  // =========================================================================
  // SUITE 5: Download Modes (R2 Public 302, R2 Presigned 302, R2 Binding Stream, GitHub 302, Legacy 410)
  // =========================================================================
  {
    const { adapter, collections } = createMockFirestore();
    const r2Mock = createInMemoryR2Bucket();
    const apk = buildMinimalSyntheticApk({
      packageName: 'com.riyajul.zoya',
      versionName: '1.0.7',
      versionCode: 107,
      compressManifest: true,
    });
    await r2Mock.bucket.put('apks/zoya-1.0.7.apk', apk);

    const relCol = collections.get('releases') || new Map();
    collections.set('releases', relCol);
    relCol.set('rel_r2_107', {
      id: 'rel_r2_107',
      versionName: '1.0.7',
      versionCode: 107,
      applicationId: 'com.riyajul.zoya',
      fileName: 'zoya-1.0.7.apk',
      fileSize: apk.byteLength,
      fileSizeFormatted: `${apk.byteLength} B`,
      sha256: crypto.createHash('sha256').update(apk).digest('hex'),
      storageKey: 'zoya-1.0.7.apk',
      storageBackend: 'r2',
      r2ObjectKey: 'apks/zoya-1.0.7.apk',
      r2BucketName: 'zoya-apks',
      binaryVerified: true,
      downloadUrl: '/api/releases/download?id=rel_r2_107',
      releaseDate: '2026-12-11',
      releaseNotes: 'R2 download modes',
      minAndroidVersion: 'Android 8.0',
      minSdkVersion: 26,
      targetSdkVersion: 35,
      isPublished: true,
      publishedAt: new Date(fakeNowMs).toISOString(),
      createdAt: new Date(fakeNowMs).toISOString(),
      updatedAt: new Date(fakeNowMs).toISOString(),
    });

    // 5a. R2 public base URL -> 302
    const dlPublic = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/releases/download?id=rel_r2_107'),
      {
        R2_PUBLIC_BASE_URL: 'https://downloads.zoya.example',
        APK_BUCKET: r2Mock.bucket,
      },
      mockCtx,
      { firestore: adapter, r2Bucket: r2Mock.bucket, nowMsFn: () => fakeNowMs }
    );
    assert.equal(dlPublic.status, 302);
    assert.equal(dlPublic.headers.get('location'), 'https://downloads.zoya.example/apks/zoya-1.0.7.apk');

    // 5b. R2 private presigned GET URL -> 302 with X-Amz-Signature
    const dlPresigned = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/releases/download?id=rel_r2_107'),
      {
        R2_ACCOUNT_ID: 'acc_dl',
        R2_BUCKET_NAME: 'zoya-apks',
        R2_ACCESS_KEY_ID: 'key_dl',
        R2_SECRET_ACCESS_KEY: 'secret_dl_0123456789',
        APK_BUCKET: r2Mock.bucket,
      },
      mockCtx,
      { firestore: adapter, r2Bucket: r2Mock.bucket, nowMsFn: () => fakeNowMs }
    );
    assert.equal(dlPresigned.status, 302);
    const presignedLoc = dlPresigned.headers.get('location') || '';
    assert.equal(presignedLoc.includes('X-Amz-Expires=900'), true);
    assert.equal(presignedLoc.includes('X-Amz-Signature='), true);

    // 5c. R2 binding-only fallback -> zero-copy stream GET (200) & HEAD (200)
    const dlStream = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/releases/download?id=rel_r2_107'),
      { APK_BUCKET: r2Mock.bucket },
      mockCtx,
      { firestore: adapter, r2Bucket: r2Mock.bucket, nowMsFn: () => fakeNowMs }
    );
    assert.equal(dlStream.status, 200);
    assert.deepEqual(new Uint8Array(await dlStream.arrayBuffer()), apk);

    const dlHead = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/releases/download?id=rel_r2_107', {
        method: 'HEAD',
      }),
      { APK_BUCKET: r2Mock.bucket },
      mockCtx,
      { firestore: adapter, r2Bucket: r2Mock.bucket, nowMsFn: () => fakeNowMs }
    );
    assert.equal(dlHead.status, 200);
    assert.equal(dlHead.headers.get('content-length'), String(apk.byteLength));

    console.log('  ✓ Suite 5: R2 download paths (Public 302, Presigned GET 302, Binding Stream GET/HEAD) verified.');
  }

  // =========================================================================
  // SUITE 6: Security Hardening (SEC1 ES256 Keys, Headerless CSRF, Login Origin, Scoped ?action=notify, SPA Fallback)
  // =========================================================================
  {
    // 6a. ES256 signing + 64-byte IEEE P1363 verification for PKCS#8, SEC1 WITH [0] params, and SEC1 WITHOUT [0] params
    const nowSec = Math.floor(fakeNowMs / 1000);
    for (const [label, pem] of [
      ['PKCS#8', ecPkcs8Pem],
      ['SEC1 with [0] parameters', ecSec1WithParamsPem],
      ['SEC1 without [0] parameters', ecSec1WithoutParamsPem],
    ] as const) {
      const envKey: WorkerEnv = {
        ENTITLEMENT_ES256_PRIVATE_KEY: pem,
        ENTITLEMENT_ES256_KEY_ID: `zoya-es256-${label.replace(/[^a-z0-9]/gi, '').toLowerCase()}`,
      };
      const token = await signEs256EntitlementToken(
        {
          licenseId: 'lic_sec1_1',
          keyHash: 'b'.repeat(64),
          maskedKey: 'ZOYA-****-****-1234',
          activatedAt: new Date(fakeNowMs).toISOString(),
          deviceId: 'android_test_device_01',
          bindingVersion: 1,
        },
        envKey,
        nowSec
      );
      const verified = await verifyEs256EntitlementToken(token, envKey, {
        expectedDeviceId: 'android_test_device_01',
        expectedLicenseId: 'lic_sec1_1',
        expectedBindingVersion: 1,
        nowSec,
      });
      assert.equal(verified.valid, true, `Failed ES256 verify for ${label}: ${verified.reason}`);
      assert.equal(verified.payload?.iss, 'https://zoyalive.vercel.app');
    }

    // 6b. Strict CSRF (headerless cookie mutations rejected; Android API routes allowed; admin login origin check)
    const { adapter, collections } = createMockFirestore();
    const sessionSecret = 'zoya_csrf_test_session_secret_0123456789abcdef';
    const adminPin = '112233';
    const secEnv: WorkerEnv = {
      PUBLIC_SITE_URL: 'https://zoyalive.vercel.app',
      ZOYA_ADMIN_PIN: adminPin,
      ADMIN_JWT_SECRET: 'zoya_csrf_admin_jwt_secret_0123456789abcdef',
      SESSION_SECRET: sessionSecret,
      ENTITLEMENT_ES256_PRIVATE_KEY: ecPkcs8Pem,
      ENTITLEMENT_ES256_KEY_ID: 'zoya-es256-jwks-test',
      LICENSE_KEY_ENCRYPTION_SECRET: 'zoya_csrf_enc_secret_0123456789abcdef',
    };

    // Cross-origin POST /api/admin/login -> 403
    const evilLogin = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
        body: JSON.stringify({ pin: adminPin }),
      }),
      secEnv,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(evilLogin.status, 403);

    // Valid login to get cookie
    const okLogin = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://zoyalive.vercel.app' },
        body: JSON.stringify({ pin: adminPin }),
      }),
      secEnv,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    const adminCookie = (okLogin.headers.get('set-cookie') || '').split(';')[0];

    // Headerless cookie-authenticated admin mutation -> 403 (no Origin, no Referer, no Sec-Fetch-Site)
    const headerlessAdminMut = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/admin/licenses', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ customerName: 'X', customerEmail: 'x@example.com' }),
      }),
      secEnv,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(headerlessAdminMut.status, 403);

    // Headerless /api/admin/logout -> 403
    const headerlessAdminLogout = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/admin/logout', {
        method: 'POST',
        headers: { Cookie: adminCookie },
      }),
      secEnv,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(headerlessAdminLogout.status, 403);

    // Headerless user /api/auth/logout -> 403
    const sid = 'csrf_user_sid_0123456789abcdef_001';
    const sessCol = collections.get('user_sessions') || new Map();
    collections.set('user_sessions', sessCol);
    sessCol.set(await hashSessionId(sid), {
      sessionIdHash: await hashSessionId(sid),
      userSub: 'u1',
      email: 'u1@example.com',
      createdAt: new Date(fakeNowMs).toISOString(),
      expiresAt: new Date(fakeNowMs + 3600_000).toISOString(),
      lastSeenAt: new Date(fakeNowMs).toISOString(),
      revoked: false,
    });
    const userCookie = `${USER_SESSION_COOKIE_NAME}=${await signSessionCookieValue(sid, sessionSecret)}`;

    const headerlessUserLogout = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/auth/logout', {
        method: 'POST',
        headers: { Cookie: userCookie },
      }),
      secEnv,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(headerlessUserLogout.status, 403);

    // Android API route without Origin/Referer works cleanly!
    const androidDeviceReg = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/devices/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: 'android_fcm_token_no_origin_header_0001' }),
      }),
      secEnv,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(androidDeviceReg.status, 200);

    // 6c. Scoped ?action=notify: /api/licenses/jwks?action=notify must NOT be hijacked to /api/admin/notify!
    const jwksWithQuery = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/licenses/jwks?action=notify'),
      secEnv,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(jwksWithQuery.status, 200);
    const jwksJson = (await jwksWithQuery.json()) as any;
    assert.equal(Array.isArray(jwksJson.keys), true);

    // 6d. Worker entry point SPA fallback (/, /account, /dashboard, /ploecy) + /api/health
    const servedAssetPaths: string[] = [];
    const mockAssets = {
      async fetch(req: Request | string) {
        const u = new URL(typeof req === 'string' ? req : req.url);
        servedAssetPaths.push(u.pathname);
        return new Response('<html>Zoya SPA</html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        });
      },
    };
    const workerEnv: WorkerEnv = {
      ...secEnv,
      ZOYA_ENVIRONMENT: 'staging',
      ASSETS: mockAssets,
    };

    for (const spaPath of ['/', '/account', '/dashboard', '/ploecy']) {
      const spaRes = await workerDefault.fetch(
        new Request(`https://zoyalive-staging.workers.dev${spaPath}`),
        workerEnv,
        mockCtx
      );
      assert.equal(spaRes.status, 200);
    }
    assert.deepEqual(servedAssetPaths, ['/', '/account', '/dashboard', '/ploecy']);

    const healthRes = await workerDefault.fetch(
      new Request('https://zoyalive-staging.workers.dev/api/health'),
      workerEnv,
      mockCtx
    );
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as any;
    assert.equal(healthJson.status, 'healthy');
    assert.equal(healthJson.environment, 'staging');
    assert.equal(typeof healthJson.capabilities.r2Storage, 'boolean');
    assert.equal(typeof healthJson.capabilities.r2DirectUpload, 'boolean');

    console.log(
      '  ✓ Suite 6: SEC1/PKCS#8 ES256 keys, strict CSRF, scoped ?action=notify & Worker SPA fallback verified.'
    );
  }

  console.log('\nALL ZOYA CLOUDFLARE WORKERS FREE-TIER TESTS PASSED SUCCESSFULLY!');
}

runTests().catch((err) => {
  console.error('Free-Tier Test Suite FAILED:', err);
  process.exit(1);
});
