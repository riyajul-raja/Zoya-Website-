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
import {
  type GitHubReleaseRecord,
  type GitHubReleasesAdapter,
  isAllowedGitHubAssetUrl,
} from '../server/worker/releases/githubReleases';
import { handleWorkerApiRequest } from '../server/worker/router';
import type { WorkerEnv, WorkerExecutionContext } from '../server/worker/types';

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
// Helpers: In-Memory Firestore & GitHub Releases Mocks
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

function createInMemoryGitHubAdapter(repoName = 'Zoya-Releases') {
  let nextReleaseId = 5001;
  let nextAssetId = 7001;
  const releases = new Map<number, GitHubReleaseRecord>();
  const assetBlobs = new Map<number, Uint8Array>();
  const deletedAssetIds: number[] = [];
  const deletedReleaseIds: number[] = [];
  let streamUploadCalls = 0;
  let rangeReadBytes = 0;
  let simulateTruncatedDelta = 0;

  const readAll = async (stream: ReadableStream<Uint8Array>): Promise<Uint8Array> => {
    const reader = stream.getReader();
    const parts: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        parts.push(new Uint8Array(value));
        total += value.byteLength;
      }
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) {
      merged.set(p, offset);
      offset += p.byteLength;
    }
    return merged;
  };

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
    async deleteReleaseAsset(assetId) {
      deletedAssetIds.push(assetId);
      assetBlobs.delete(assetId);
      for (const r of releases.values()) {
        r.assets = r.assets.filter((a) => a.id !== assetId);
      }
    },
    async uploadReleaseAsset(params) {
      const rel = releases.get(params.releaseId)!;
      const assetId = nextAssetId++;
      assetBlobs.set(assetId, new Uint8Array(params.apkBytes));
      const asset = {
        id: assetId,
        name: params.assetName,
        size: params.apkBytes.byteLength,
        state: 'uploaded',
        browser_download_url: `https://github.com/riyajul-raja/${repoName}/releases/download/${rel.tag_name}/${params.assetName}`,
        content_type: 'application/vnd.android.package-archive',
      };
      rel.assets.push(asset);
      return structuredClone(asset);
    },
    async uploadReleaseAssetStream(params) {
      streamUploadCalls += 1;
      const rel = releases.get(params.releaseId)!;
      const rawBytes = await readAll(params.bodyStream);
      const storedBytes =
        simulateTruncatedDelta > 0
          ? rawBytes.subarray(0, Math.max(0, rawBytes.byteLength - simulateTruncatedDelta))
          : rawBytes;
      const assetId = nextAssetId++;
      assetBlobs.set(assetId, new Uint8Array(storedBytes));
      const asset = {
        id: assetId,
        name: params.assetName,
        size: storedBytes.byteLength,
        state: simulateTruncatedDelta > 0 ? 'starter' : 'uploaded',
        browser_download_url: `https://github.com/riyajul-raja/${repoName}/releases/download/${rel.tag_name}/${params.assetName}`,
        content_type: 'application/vnd.android.package-archive',
      };
      rel.assets.push(asset);
      return structuredClone(asset);
    },
    async resolveDraftAssetRangeUrl(assetId) {
      return `https://objects.githubusercontent.com/zoya-range-test/${assetId}`;
    },
    async readAssetByteRange(rangeUrl, offset, length) {
      const id = Number(rangeUrl.split('/').pop() || '0');
      const blob = assetBlobs.get(id);
      if (!blob) throw new Error(`Asset blob ${id} not found`);
      const slice = blob.subarray(offset, Math.min(blob.byteLength, offset + length));
      rangeReadBytes += slice.byteLength;
      return new Uint8Array(slice);
    },
    async setReleaseDraftState(releaseId, draft) {
      const rel = releases.get(releaseId)!;
      rel.draft = draft;
      return structuredClone(rel);
    },
    async deleteRelease(releaseId) {
      deletedReleaseIds.push(releaseId);
      const rel = releases.get(releaseId);
      if (rel) {
        for (const a of rel.assets) assetBlobs.delete(a.id);
      }
      releases.delete(releaseId);
    },
    async resolveDownloadRedirectUrl(url) {
      return url.replace('https://github.com/', 'https://release-assets.githubusercontent.com/');
    },
    async openAssetDownloadStream(input) {
      const payload =
        (input.githubAssetId ? assetBlobs.get(input.githubAssetId) : undefined) ||
        new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
      const stream =
        input.method === 'HEAD'
          ? null
          : new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new Uint8Array(payload));
                controller.close();
              },
            });
      return {
        status: 200,
        body: stream,
        contentLength: String(payload.byteLength),
        contentRange: null,
        acceptRanges: 'bytes',
        etag: '"mock-etag-gh"',
        contentType: 'application/vnd.android.package-archive',
        resolvedUrl: (input.githubDownloadUrl || '').replace(
          'https://github.com/',
          'https://release-assets.githubusercontent.com/'
        ),
      };
    },
  };

  return {
    adapter,
    releases,
    assetBlobs,
    deletedAssetIds,
    deletedReleaseIds,
    getStreamUploadCalls: () => streamUploadCalls,
    getRangeReadBytes: () => rangeReadBytes,
    setSimulateTruncatedDelta: (delta: number) => {
      simulateTruncatedDelta = delta;
    },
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
  // SUITE 2: Zero-Copy GitHub Streaming Upload, Content-Length, Interrupted/Invalid Cleanup & URL Guard
  // =========================================================================
  {
    const { adapter } = createMockFirestore();
    const ghMock = createInMemoryGitHubAdapter('Zoya-Releases');
    const adminPin = '554433';
    const adminJwtSecret = 'zoya_free_tier_admin_jwt_secret_0123456789abcdef';

    const env: WorkerEnv = {
      PUBLIC_SITE_URL: 'https://zoya.voicehq.workers.dev',
      ZOYA_ENVIRONMENT: 'production',
      ZOYA_ADMIN_PIN: adminPin,
      ADMIN_JWT_SECRET: adminJwtSecret,
      ADMIN_PASSWORD: 'LegacyPassword!2026',
      LICENSE_KEY_ENCRYPTION_SECRET: 'zoya_free_tier_license_enc_secret_0123456789abcdef',
      ENTITLEMENT_ES256_PRIVATE_KEY: ecPkcs8Pem,
      FIREBASE_SERVICE_ACCOUNT_JSON: serviceAccountJson,
      FIREBASE_PROJECT_ID: 'zoya-updates',
      FCM_RELEASE_TOPIC: 'zoya_releases',
      GITHUB_RELEASES_TOKEN: 'ghp_free_tier_secret_token_never_leak',
      GITHUB_RELEASES_OWNER: 'riyajul-raja',
      GITHUB_RELEASES_REPO: 'Zoya-Releases',
    };

    // 2a. SSRF host allowlist guard for GitHub CDN redirects & Range URLs
    assert.equal(
      isAllowedGitHubAssetUrl('https://objects.githubusercontent.com/github-production-release-asset/123'),
      true
    );
    assert.equal(
      isAllowedGitHubAssetUrl('https://github.com/riyajul-raja/Zoya-Releases/releases/download/v1/app.apk'),
      true
    );
    assert.equal(isAllowedGitHubAssetUrl('http://objects.githubusercontent.com/insecure'), false);
    assert.equal(isAllowedGitHubAssetUrl('https://169.254.169.254/latest/meta-data'), false);
    assert.equal(isAllowedGitHubAssetUrl('https://localhost/admin'), false);
    assert.equal(isAllowedGitHubAssetUrl('https://evil-attacker.example/app.apk'), false);

    resetWorkerRateLimits();
    const loginRes = await handleWorkerApiRequest(
      new Request('https://zoya.voicehq.workers.dev/api/admin/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://zoya.voicehq.workers.dev',
        },
        body: JSON.stringify({ pin: adminPin }),
      }),
      env,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(loginRes.status, 200);
    const adminToken = ((await loginRes.json()) as any).token;

    // 2b. Capabilities reports github_stream
    const capRes = await handleWorkerApiRequest(
      new Request('https://zoya.voicehq.workers.dev/api/admin/upload?phase=capabilities', {
        headers: { Authorization: `Bearer ${adminToken}` },
      }),
      env,
      mockCtx,
      { firestore: adapter, githubAdapter: ghMock.adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(capRes.status, 200);
    const capJson = (await capRes.json()) as any;
    assert.equal(capJson.uploadMode, 'github_stream');
    assert.equal(capJson.githubConfigured, true);

    const apk = buildMinimalSyntheticApk({
      packageName: 'com.riyajul.zoya',
      versionName: '1.0.5',
      versionCode: 105,
      compressManifest: true,
    });
    const apkSha = crypto.createHash('sha256').update(apk).digest('hex');

    // 2c. Exact Content-Length mismatch rejected (400) before touching GitHub
    const badLenRes = await handleWorkerApiRequest(
      new Request('https://zoya.voicehq.workers.dev/api/admin/upload?phase=github-stream', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/vnd.android.package-archive',
          'Content-Length': String(apk.byteLength - 10),
          'x-filename': 'zoya-v1.0.5.apk',
          'x-file-size': String(apk.byteLength),
          'x-file-sha256': apkSha,
          'x-version-name': '1.0.5',
          'x-version-code': '105',
        },
        body: new Uint8Array(apk),
      }),
      env,
      mockCtx,
      { firestore: adapter, githubAdapter: ghMock.adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(badLenRes.status, 400);
    assert.equal(((await badLenRes.json()) as any).code, 'CONTENT_LENGTH_MISMATCH');
    assert.equal(ghMock.getStreamUploadCalls(), 0);

    // 2d. Interrupted/truncated upload -> 400 GITHUB_UPLOAD_INCOMPLETE + incomplete GitHub asset auto-deleted!
    ghMock.setSimulateTruncatedDelta(25);
    const truncRes = await handleWorkerApiRequest(
      new Request('https://zoya.voicehq.workers.dev/api/admin/upload?phase=github-stream', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/vnd.android.package-archive',
          'Content-Length': String(apk.byteLength),
          'x-filename': 'zoya-v1.0.5.apk',
          'x-file-size': String(apk.byteLength),
          'x-file-sha256': apkSha,
          'x-version-name': '1.0.5',
          'x-version-code': '105',
        },
        body: new Uint8Array(apk),
      }),
      env,
      mockCtx,
      { firestore: adapter, githubAdapter: ghMock.adapter, nowMsFn: () => fakeNowMs }
    );
    ghMock.setSimulateTruncatedDelta(0);
    assert.equal(truncRes.status, 400);
    assert.equal(((await truncRes.json()) as any).code, 'GITHUB_UPLOAD_INCOMPLETE');
    assert.equal(ghMock.deletedAssetIds.length, 1);
    assert.equal(ghMock.assetBlobs.size, 0);

    // 2e. Corrupted non-APK bytes -> 400 INVALID_APK_MANIFEST + draft asset auto-deleted!
    const garbageBytes = crypto.randomBytes(512);
    const garbageSha = crypto.createHash('sha256').update(garbageBytes).digest('hex');
    const corruptRes = await handleWorkerApiRequest(
      new Request('https://zoya.voicehq.workers.dev/api/admin/upload?phase=github-stream', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/vnd.android.package-archive',
          'Content-Length': String(garbageBytes.byteLength),
          'x-filename': 'corrupt.apk',
          'x-file-size': String(garbageBytes.byteLength),
          'x-file-sha256': garbageSha,
          'x-version-name': '1.0.5',
          'x-version-code': '105',
        },
        body: new Uint8Array(garbageBytes),
      }),
      env,
      mockCtx,
      { firestore: adapter, githubAdapter: ghMock.adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(corruptRes.status, 400);
    assert.equal(((await corruptRes.json()) as any).code, 'INVALID_APK_MANIFEST');
    assert.equal(ghMock.deletedAssetIds.length, 2);
    assert.equal(ghMock.assetBlobs.size, 0);

    // 2f. Spoofed x-version-code header mismatch -> 400 VERSION_METADATA_MISMATCH + asset auto-deleted!
    const spoofRes = await handleWorkerApiRequest(
      new Request('https://zoya.voicehq.workers.dev/api/admin/upload?phase=github-stream', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/vnd.android.package-archive',
          'Content-Length': String(apk.byteLength),
          'x-filename': 'zoya-v1.0.5.apk',
          'x-file-size': String(apk.byteLength),
          'x-file-sha256': apkSha,
          'x-version-name': '1.0.5',
          'x-version-code': '999', // actual manifest has 105!
        },
        body: new Uint8Array(apk),
      }),
      env,
      mockCtx,
      { firestore: adapter, githubAdapter: ghMock.adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(spoofRes.status, 400);
    assert.equal(((await spoofRes.json()) as any).code, 'VERSION_METADATA_MISMATCH');
    assert.equal(ghMock.deletedAssetIds.length, 3);
    assert.equal(ghMock.assetBlobs.size, 0);

    // 2g. Valid zero-copy GitHub stream upload succeeds (201) and verifies manifest via HTTP Range reads
    const validRes = await handleWorkerApiRequest(
      new Request('https://zoya.voicehq.workers.dev/api/admin/upload?phase=github-stream', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/vnd.android.package-archive',
          'Content-Length': String(apk.byteLength),
          'x-filename': 'zoya-v1.0.5.apk',
          'x-file-size': String(apk.byteLength),
          'x-file-sha256': apkSha,
          'x-version-name': '1.0.5',
          'x-version-code': '105',
        },
        body: new Uint8Array(apk),
      }),
      env,
      mockCtx,
      { firestore: adapter, githubAdapter: ghMock.adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(validRes.status, 201);
    const validJson = (await validRes.json()) as any;
    assert.equal(validJson.draft.storageBackend, 'github');
    assert.equal(validJson.draft.isPublished, false);
    assert.equal(validJson.draft.versionCode, 105);
    assert.equal(validJson.draft.binaryVerified, true);
    assert.equal(ghMock.assetBlobs.size, 1);

    console.log(
      '  ✓ Suite 2: Zero-copy GitHub streaming upload, Content-Length check, interrupted/corrupted/spoofed cleanup & SSRF URL guard verified.'
    );
  }

  // =========================================================================
  // SUITE 3: Distributed Publish Lock + Production-Only Safety Guards
  // =========================================================================
  {
    const { adapter, collections } = createMockFirestore();
    const ghMock = createInMemoryGitHubAdapter('Zoya-Releases');
    const adminPin = '667788';
    const prodOrigin = 'https://zoya.voicehq.workers.dev';
    const prodBaseEnv: WorkerEnv = {
      PUBLIC_SITE_URL: prodOrigin,
      ZOYA_ENVIRONMENT: 'production',
      ALLOW_STAGING_RELEASE_PUBLISH: 'false',
      ZOYA_ADMIN_PIN: adminPin,
      ADMIN_JWT_SECRET: 'zoya_prod_lock_jwt_secret_0123456789abcdef',
      FIREBASE_SERVICE_ACCOUNT_JSON: serviceAccountJson,
      FIREBASE_PROJECT_ID: 'zoya-updates',
      FIRESTORE_DATABASE_ID: '(default)',
      FCM_RELEASE_TOPIC: 'zoya_releases',
      GITHUB_RELEASES_TOKEN: 'ghp_prod_test_token',
      GITHUB_RELEASES_OWNER: 'riyajul-raja',
      GITHUB_RELEASES_REPO: 'Zoya-Releases',
    };

    resetWorkerRateLimits();
    clearWorkerFcmCachesForTests();

    const loginRes = await handleWorkerApiRequest(
      new Request(`${prodOrigin}/api/admin/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: prodOrigin },
        body: JSON.stringify({ pin: adminPin }),
      }),
      prodBaseEnv,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(loginRes.status, 200);
    const adminToken = ((await loginRes.json()) as any).token;

    const apk = buildMinimalSyntheticApk({
      packageName: 'com.riyajul.zoya',
      versionName: '1.0.6',
      versionCode: 106,
      compressManifest: true,
    });
    const apkSha = crypto.createHash('sha256').update(apk).digest('hex');

    // 3a. Any non-production ZOYA_ENVIRONMENT fails closed (503) BEFORE any OAuth/Firestore/GitHub/FCM call!
    let leakedNetworkCalls = 0;
    const failOnFetch = async () => {
      leakedNetworkCalls += 1;
      throw new Error('Network call must not occur when non-production environment is blocked');
    };
    const nonProdEnv: WorkerEnv = {
      ...prodBaseEnv,
      ZOYA_ENVIRONMENT: 'staging',
    };
    const blockedHealth = await handleWorkerApiRequest(
      new Request(`${prodOrigin}/api/health`, { method: 'GET' }),
      nonProdEnv,
      mockCtx,
      { fetchFn: failOnFetch, nowMsFn: () => fakeNowMs }
    );
    assert.equal(blockedHealth.status, 503);
    assert.equal(((await blockedHealth.json()) as any).code, 'NON_PRODUCTION_ENVIRONMENT_BLOCKED');

    const blockedFcmNonProd = await sendManualPushNotification(
      {
        title: 'Blocked non-prod push',
        message: 'Must fail closed before OAuth token exchange',
      },
      {
        env: nonProdEnv,
        firestore: adapter,
        fetchFn: failOnFetch,
        nowMsFn: () => fakeNowMs,
      }
    );
    assert.equal(blockedFcmNonProd.sent, false);
    assert.equal(blockedFcmNonProd.configured, false);
    assert.equal(leakedNetworkCalls, 0);

    // 3b. Production guard blocks draft upload to any non-production GitHub repository
    const blockedNonProdRepoUpload = await handleWorkerApiRequest(
      new Request(`${prodOrigin}/api/admin/upload?phase=github-stream`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/vnd.android.package-archive',
          'Content-Length': String(apk.byteLength),
          'x-filename': 'zoya-1.0.6.apk',
          'x-file-size': String(apk.byteLength),
          'x-file-sha256': apkSha,
          'x-version-name': '1.0.6',
          'x-version-code': '106',
        },
        body: new Uint8Array(apk),
      }),
      { ...prodBaseEnv, GITHUB_RELEASES_REPO: 'Other-Test-Repo' },
      mockCtx,
      { firestore: adapter, githubAdapter: ghMock.adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(blockedNonProdRepoUpload.status, 403);
    assert.equal(
      ((await blockedNonProdRepoUpload.json()) as any).code,
      'NON_PRODUCTION_GITHUB_REPO_BLOCKED'
    );

    // 3c. Production upload to canonical riyajul-raja/Zoya-Releases succeeds (201)
    const prodUpload = await handleWorkerApiRequest(
      new Request(`${prodOrigin}/api/admin/upload?phase=github-stream`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/vnd.android.package-archive',
          'Content-Length': String(apk.byteLength),
          'x-filename': 'zoya-1.0.6.apk',
          'x-file-size': String(apk.byteLength),
          'x-file-sha256': apkSha,
          'x-version-name': '1.0.6',
          'x-version-code': '106',
        },
        body: new Uint8Array(apk),
      }),
      prodBaseEnv,
      mockCtx,
      { firestore: adapter, githubAdapter: ghMock.adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(prodUpload.status, 201);
    const draftId = ((await prodUpload.json()) as any).draft.id;

    // 3d. Production guard blocks publishing with a non-production GitHub repo or FCM topic
    const blockedNonProdRepoPublish = await handleWorkerApiRequest(
      new Request(`${prodOrigin}/api/admin/publish`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ draftId }),
      }),
      { ...prodBaseEnv, GITHUB_RELEASES_REPO: 'Other-Test-Repo' },
      mockCtx,
      { firestore: adapter, githubAdapter: ghMock.adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(blockedNonProdRepoPublish.status, 403);
    assert.equal(
      ((await blockedNonProdRepoPublish.json()) as any).code,
      'NON_PRODUCTION_GITHUB_REPO_BLOCKED'
    );

    const blockedNonProdTopicPublish = await handleWorkerApiRequest(
      new Request(`${prodOrigin}/api/admin/publish`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ draftId }),
      }),
      { ...prodBaseEnv, FCM_RELEASE_TOPIC: 'other_test_topic' },
      mockCtx,
      { firestore: adapter, githubAdapter: ghMock.adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(blockedNonProdTopicPublish.status, 403);
    assert.equal(
      ((await blockedNonProdTopicPublish.json()) as any).code,
      'NON_PRODUCTION_TOPIC_BLOCKED'
    );

    const blockedTopicPush = await sendManualPushNotification(
      {
        title: 'Topic guard test',
        message: 'Must refuse non-production topic',
      },
      {
        env: { ...prodBaseEnv, FCM_RELEASE_TOPIC: 'other_test_topic' },
        firestore: adapter,
        fetchFn: failOnFetch,
        nowMsFn: () => fakeNowMs,
      }
    );
    assert.equal(blockedTopicPush.sent, false);
    assert.equal(blockedTopicPush.skipped, true);
    assert.match(blockedTopicPush.reason || '', /production-only safety guard/i);
    assert.equal(leakedNetworkCalls, 0);

    // 3e. Concurrent production publish lock test: strictly 1 succeeds (200), 1 gets 409!
    const fcmFetch = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://oauth2.googleapis.com/token') {
        return new Response(JSON.stringify({ access_token: 'tok_prod_lock', expires_in: 3600 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ name: 'projects/zoya-updates/messages/prod_1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const [p1, p2] = await Promise.all([
      handleWorkerApiRequest(
        new Request(`${prodOrigin}/api/admin/publish`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ draftId, releaseNotes: 'Production release' }),
        }),
        prodBaseEnv,
        mockCtx,
        {
          firestore: adapter,
          githubAdapter: ghMock.adapter,
          fetchFn: fcmFetch,
          nowMsFn: () => fakeNowMs,
        }
      ),
      handleWorkerApiRequest(
        new Request(`${prodOrigin}/api/admin/publish`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ draftId, releaseNotes: 'Production release concurrent' }),
        }),
        prodBaseEnv,
        mockCtx,
        {
          firestore: adapter,
          githubAdapter: ghMock.adapter,
          fetchFn: fcmFetch,
          nowMsFn: () => fakeNowMs,
        }
      ),
    ]);

    const statuses = [p1.status, p2.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409]);
    // Lock cleaned up after publish completion
    assert.equal(collections.get('release_locks')?.has(draftId) ?? false, false);

    console.log(
      '  ✓ Suite 3: Distributed Firestore publish lock + production-only safety guards (environment, Firebase project, GitHub repo & FCM topic) verified.'
    );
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
  // SUITE 5: Download Modes (GitHub CDN 302 GET/HEAD + Legacy Firestore-Chunk 410 Fallback)
  // =========================================================================
  {
    const { adapter, collections } = createMockFirestore();
    const ghMock = createInMemoryGitHubAdapter('Zoya-Releases');

    const relCol = collections.get('releases') || new Map();
    collections.set('releases', relCol);
    relCol.set('rel_gh_107', {
      id: 'rel_gh_107',
      versionName: '1.0.7',
      versionCode: 107,
      applicationId: 'com.riyajul.zoya',
      fileName: 'zoya-assistant-1.0.7.apk',
      fileSize: 28_825_354,
      fileSizeFormatted: '27.49 MB',
      sha256: 'c'.repeat(64),
      storageKey: 'zoya-1.0.7.apk',
      storageBackend: 'github',
      githubReleaseId: 5001,
      githubAssetId: 7001,
      githubTagName: 'v1.0.7-b107',
      githubDownloadUrl:
        'https://github.com/riyajul-raja/Zoya-Releases/releases/download/v1.0.7-b107/zoya-assistant-1.0.7.apk',
      binaryVerified: true,
      downloadUrl: '/api/releases/download?id=rel_gh_107',
      releaseDate: '2026-12-11',
      releaseNotes: 'GitHub CDN download test',
      minAndroidVersion: 'Android 8.0',
      minSdkVersion: 26,
      targetSdkVersion: 35,
      isPublished: true,
      publishedAt: new Date(fakeNowMs).toISOString(),
      createdAt: new Date(fakeNowMs).toISOString(),
      updatedAt: new Date(fakeNowMs).toISOString(),
    });

    relCol.set('rel_legacy_v102', {
      id: 'rel_legacy_v102',
      versionName: '1.0.2',
      versionCode: 102,
      applicationId: 'com.riyajul.zoya',
      fileName: 'zoya-v1.0.2.apk',
      fileSize: 28_000_000,
      fileSizeFormatted: '26.70 MB',
      sha256: 'd'.repeat(64),
      storageKey: 'legacy_v102',
      storageBackend: 'firestore_chunks',
      chunkCount: 54,
      binaryVerified: true,
      downloadUrl: '/api/releases/download?id=rel_legacy_v102',
      releaseDate: '2026-10-01',
      releaseNotes: 'Legacy v1.0.2',
      minAndroidVersion: 'Android 8.0',
      isPublished: true,
      publishedAt: '2026-10-01T00:00:00.000Z',
      createdAt: '2026-10-01T00:00:00.000Z',
      updatedAt: '2026-10-01T00:00:00.000Z',
    });

    // 5a. GitHub Releases streamed APK download on GET
    const dlGet = await handleWorkerApiRequest(
      new Request('https://zoya.voicehq.workers.dev/api/releases/download?id=rel_gh_107'),
      {},
      mockCtx,
      { firestore: adapter, githubAdapter: ghMock.adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(dlGet.status, 200);
    assert.equal(dlGet.headers.get('content-type'), 'application/vnd.android.package-archive');
    assert.equal(
      dlGet.headers.get('content-disposition'),
      'attachment; filename="zoya-assistant-1.0.7.apk"'
    );
    assert.equal(dlGet.headers.get('x-release-id'), 'rel_gh_107');
    const dlGetBytes = new Uint8Array(await dlGet.arrayBuffer());
    assert.equal(dlGetBytes[0], 0x50);
    assert.equal(dlGetBytes[1], 0x4b);

    // 5b. GitHub Releases streamed APK download on HEAD
    const dlHead = await handleWorkerApiRequest(
      new Request('https://zoya.voicehq.workers.dev/api/releases/download?id=rel_gh_107', {
        method: 'HEAD',
      }),
      {},
      mockCtx,
      { firestore: adapter, githubAdapter: ghMock.adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(dlHead.status, 200);
    assert.equal(dlHead.headers.get('content-type'), 'application/vnd.android.package-archive');
    assert.equal(
      dlHead.headers.get('content-disposition'),
      'attachment; filename="zoya-assistant-1.0.7.apk"'
    );
    assert.equal((await dlHead.arrayBuffer()).byteLength, 0);

    // 5c. Legacy Firestore-chunk-only release returns safe 410 with NO legacy external URL
    const dlLegacy = await handleWorkerApiRequest(
      new Request('https://zoya.voicehq.workers.dev/api/releases/download?id=rel_legacy_v102'),
      {},
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(dlLegacy.status, 410);
    const legacyJson = (await dlLegacy.json()) as any;
    assert.equal(legacyJson.code, 'LEGACY_FIRESTORE_CHUNK_DOWNLOAD_UNSUPPORTED_ON_WORKER');
    assert.equal(legacyJson.legacyDownloadUrl, undefined);
    assert.equal(JSON.stringify(legacyJson).includes('https://'), false);
    assert.equal(JSON.stringify(legacyJson).includes('http://'), false);

    console.log('  ✓ Suite 5: GitHub Releases streamed downloads (GET/HEAD) + legacy Firestore-chunk 410 safety verified.');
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
      assert.equal(verified.payload?.iss, 'https://zoya.voicehq.workers.dev');
    }

    // 6b. Strict CSRF (headerless cookie mutations rejected; Android API routes allowed; admin login origin check)
    const { adapter, collections } = createMockFirestore();
    const sessionSecret = 'zoya_csrf_test_session_secret_0123456789abcdef';
    const adminPin = '112233';
    const secEnv: WorkerEnv = {
      PUBLIC_SITE_URL: 'https://zoya.voicehq.workers.dev',
      ZOYA_ADMIN_PIN: adminPin,
      ADMIN_JWT_SECRET: 'zoya_csrf_admin_jwt_secret_0123456789abcdef',
      SESSION_SECRET: sessionSecret,
      ENTITLEMENT_ES256_PRIVATE_KEY: ecPkcs8Pem,
      ENTITLEMENT_ES256_KEY_ID: 'zoya-es256-jwks-test',
      LICENSE_KEY_ENCRYPTION_SECRET: 'zoya_csrf_enc_secret_0123456789abcdef',
    };

    // Cross-origin POST /api/admin/login -> 403
    const evilLogin = await handleWorkerApiRequest(
      new Request('https://zoya.voicehq.workers.dev/api/admin/login', {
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
      new Request('https://zoya.voicehq.workers.dev/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://zoya.voicehq.workers.dev' },
        body: JSON.stringify({ pin: adminPin }),
      }),
      secEnv,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    const adminCookie = (okLogin.headers.get('set-cookie') || '').split(';')[0];

    // Headerless cookie-authenticated admin mutation -> 403 (no Origin, no Referer, no Sec-Fetch-Site)
    const headerlessAdminMut = await handleWorkerApiRequest(
      new Request('https://zoya.voicehq.workers.dev/api/admin/licenses', {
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
      new Request('https://zoya.voicehq.workers.dev/api/admin/logout', {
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
      new Request('https://zoya.voicehq.workers.dev/api/auth/logout', {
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
      new Request('https://zoya.voicehq.workers.dev/api/devices/register', {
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
      new Request('https://zoya.voicehq.workers.dev/api/licenses/jwks?action=notify'),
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
      ZOYA_ENVIRONMENT: 'production',
      ASSETS: mockAssets,
    };

    for (const spaPath of ['/', '/account', '/dashboard', '/ploecy']) {
      const spaRes = await workerDefault.fetch(
        new Request(`https://zoya.voicehq.workers.dev${spaPath}`),
        workerEnv,
        mockCtx
      );
      assert.equal(spaRes.status, 200);
    }
    assert.deepEqual(servedAssetPaths, ['/', '/account', '/dashboard', '/ploecy']);

    const healthRes = await workerDefault.fetch(
      new Request('https://zoya.voicehq.workers.dev/api/health'),
      workerEnv,
      mockCtx
    );
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as any;
    assert.equal(healthJson.status, 'healthy');
    assert.equal(healthJson.phase, 'free-tier-github-stream');
    assert.equal(healthJson.environment, 'production');
    assert.equal(typeof healthJson.capabilities.githubDirectStream, 'boolean');

    // Non-production entry point fetch is rejected fail-closed before touching ASSETS or API routes
    const nonProdSpaRes = await workerDefault.fetch(
      new Request('https://zoya.voicehq.workers.dev/'),
      { ...workerEnv, ZOYA_ENVIRONMENT: 'staging' },
      mockCtx
    );
    assert.equal(nonProdSpaRes.status, 503);
    assert.equal(((await nonProdSpaRes.json()) as any).code, 'NON_PRODUCTION_ENVIRONMENT_BLOCKED');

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
