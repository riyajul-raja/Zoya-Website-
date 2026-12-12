import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import * as nodeApkParser from '../server/apkParser';
import { hashSessionId, signSessionCookieValue } from '../server/worker/auth/crypto';
import { USER_SESSION_COOKIE_NAME } from '../server/worker/auth/userAuth';
import { clearWorkerFcmCachesForTests } from '../server/worker/fcm/service';
import type { WorkerFirestoreAdapter } from '../server/worker/firestore/adapter';
import { resetWorkerRateLimits } from '../server/worker/rateLimit';
import { parseApkBuffer as workerParseApkBuffer } from '../server/worker/releases/apkParser';
import type {
  GitHubReleaseRecord,
  GitHubReleasesAdapter,
} from '../server/worker/releases/githubReleases';
import { computeR2CompositePartsSha256 } from '../server/worker/releases/r2Storage';
import { APK_CHUNK_SIZE } from '../server/worker/releases/storage';
import { handleWorkerApiRequest } from '../server/worker/router';
import type {
  WorkerEnv,
  WorkerExecutionContext,
  WorkerR2Bucket,
  WorkerR2ObjectBody,
} from '../server/worker/types';

// ---------------------------------------------------------------------------
// 1. Minimal Real ZIP + Android Binary XML (AXML) Test APK Builder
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
  header.writeUInt16LE(0x0001, 0); // RES_STRING_POOL_TYPE
  header.writeUInt16LE(headerSize, 2);
  header.writeUInt32LE(chunkSize, 4);
  header.writeUInt32LE(strings.length, 8);
  header.writeUInt32LE(0, 12); // styleCount
  header.writeUInt32LE(0, 16); // flags (UTF-16LE)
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
  buf.writeUInt16LE(0x0102, 0); // RES_XML_START_ELEMENT_TYPE
  buf.writeUInt16LE(headerSize, 2);
  buf.writeUInt32LE(chunkSize, 4);
  buf.writeUInt32LE(1, 8); // lineNumber
  buf.writeInt32LE(-1, 12); // comment

  buf.writeInt32LE(-1, 16); // namespace
  buf.writeInt32LE(params.nameIdx, 20);
  buf.writeUInt16LE(20, 24); // attrStart relative to offset+16
  buf.writeUInt16LE(attrSize, 26);
  buf.writeUInt16LE(attrCount, 28);

  for (let i = 0; i < attrCount; i++) {
    const a = params.attrs[i];
    const aOff = headerSize + extSize + i * attrSize;
    buf.writeInt32LE(-1, aOff + 0); // ns
    buf.writeInt32LE(a.nameIdx, aOff + 4);
    buf.writeInt32LE(a.rawValueIdx, aOff + 8);
    buf.writeUInt16LE(8, aOff + 12);
    buf.writeUInt8(0, aOff + 14);
    buf.writeUInt8(a.dataType, aOff + 15);
    buf.writeInt32LE(a.dataValue, aOff + 16);
  }
  return buf;
}

function buildMinimalSyntheticApk(params: {
  packageName: string;
  versionName: string;
  versionCode: number;
  minSdkVersion?: number;
  targetSdkVersion?: number;
  compressManifest?: boolean;
  extraPayloadBytes?: number;
}): Uint8Array {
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
      { nameIdx: 8, rawValueIdx: -1, dataType: 0x10, dataValue: params.targetSdkVersion ?? 34 },
    ],
  });

  const xmlBody = Buffer.concat([stringPool, manifestStart, usesSdkStart]);
  const xmlHeader = Buffer.alloc(8);
  xmlHeader.writeUInt16LE(0x0003, 0); // RES_XML_TYPE
  xmlHeader.writeUInt16LE(8, 2);
  xmlHeader.writeUInt32LE(8 + xmlBody.length, 4);
  const axml = Buffer.concat([xmlHeader, xmlBody]);

  const method = params.compressManifest ? 8 : 0;
  const manifestPayload = params.compressManifest ? zlib.deflateRawSync(axml) : axml;

  const entries: Array<{ name: string; method: number; uncomp: Buffer; comp: Buffer }> = [
    {
      name: 'AndroidManifest.xml',
      method,
      uncomp: axml,
      comp: manifestPayload,
    },
  ];

  if (params.extraPayloadBytes && params.extraPayloadBytes > 0) {
    const pad = Buffer.alloc(params.extraPayloadBytes, 0x41);
    entries.push({
      name: 'classes.dex',
      method: 0,
      uncomp: pad,
      comp: pad,
    });
  }

  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf-8');
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(entry.method, 8);
    lfh.writeUInt32LE(0, 14);
    lfh.writeUInt32LE(entry.comp.length, 18);
    lfh.writeUInt32LE(entry.uncomp.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    const localOffset = offset;
    localParts.push(lfh, nameBuf, entry.comp);
    offset += lfh.length + nameBuf.length + entry.comp.length;

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0, 8);
    cdh.writeUInt16LE(entry.method, 10);
    cdh.writeUInt32LE(0, 16);
    cdh.writeUInt32LE(entry.comp.length, 20);
    cdh.writeUInt32LE(entry.uncomp.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt32LE(localOffset, 42);
    cdParts.push(cdh, nameBuf);
  }

  const cdOffset = offset;
  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return new Uint8Array(Buffer.concat([...localParts, cdBuf, eocd]));
}

function toBody(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

// ---------------------------------------------------------------------------
// 2. Instrumented Mock Firestore & Mocks
// ---------------------------------------------------------------------------
interface FirestoreCounters {
  gets: number;
  batchGets: number;
  queries: number;
  writes: number;
  commits: number;
  transactions: number;
}

function createMockFirestore(): {
  adapter: WorkerFirestoreAdapter;
  collections: Map<string, Map<string, Record<string, any>>>;
  counters: FirestoreCounters;
  resetCounters: () => void;
  setBlockPublishSave: (block: boolean, targetId?: string) => void;
} {
  const collections = new Map<string, Map<string, Record<string, any>>>();
  const counters: FirestoreCounters = {
    gets: 0,
    batchGets: 0,
    queries: 0,
    writes: 0,
    commits: 0,
    transactions: 0,
  };
  let blockPublishSave = false;
  let blockTargetId = '';

  const getCol = (name: string) => {
    let col = collections.get(name);
    if (!col) {
      col = new Map();
      collections.set(name, col);
    }
    return col;
  };

  const cloneVal = (v: any): any => {
    if (v instanceof Uint8Array) {
      const c = new Uint8Array(v.byteLength);
      c.set(v);
      return c;
    }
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
        counters.commits += 1;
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
      counters.gets += 1;
      const data = getCol(collectionName).get(docId);
      return {
        exists: Boolean(data),
        id: docId,
        data: data ? cloneVal(data) : undefined,
      };
    },
    async batchGetDocuments(refs) {
      counters.batchGets += 1;
      return refs.map((r) => {
        const data = getCol(r.collectionName).get(r.docId);
        return {
          exists: Boolean(data),
          id: r.docId,
          data: data ? cloneVal(data) : undefined,
        };
      });
    },
    async queryDocumentsEq(collectionName, field, value, maxResults = 1) {
      counters.queries += 1;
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
      if (
        blockPublishSave &&
        collectionName === 'releases' &&
        docId === blockTargetId &&
        data.isPublished === true
      ) {
        throw new Error('Simulated Firestore write failure on publish commit');
      }
      counters.writes += 1;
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
      counters.transactions += 1;
      const stagedWrites: Array<() => void> = [];
      const result = await fn({
        async get(collectionName, docId) {
          counters.gets += 1;
          const data = getCol(collectionName).get(docId);
          return {
            exists: Boolean(data),
            id: docId,
            data: data ? cloneVal(data) : undefined,
          };
        },
        set(collectionName, docId, data, options) {
          stagedWrites.push(() => {
            counters.writes += 1;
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
          stagedWrites.push(() => {
            getCol(collectionName).delete(docId);
          });
        },
      });
      for (const commit of stagedWrites) {
        commit();
      }
      return result;
    },
  };

  return {
    adapter,
    collections,
    counters,
    resetCounters() {
      counters.gets = 0;
      counters.batchGets = 0;
      counters.queries = 0;
      counters.writes = 0;
      counters.commits = 0;
      counters.transactions = 0;
    },
    setBlockPublishSave(block: boolean, targetId = '') {
      blockPublishSave = block;
      blockTargetId = targetId;
    },
  };
}

function createInMemoryGitHubAdapter(): {
  adapter: GitHubReleasesAdapter;
  releases: Map<number, GitHubReleaseRecord>;
  revertedReleaseIds: number[];
  deletedAssetIds: number[];
} {
  let nextReleaseId = 9001;
  let nextAssetId = 7001;
  const releases = new Map<number, GitHubReleaseRecord>();
  const revertedReleaseIds: number[] = [];
  const deletedAssetIds: number[] = [];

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
      for (const r of releases.values()) {
        r.assets = r.assets.filter((a) => a.id !== assetId);
      }
    },
    async uploadReleaseAsset(params) {
      const rel = releases.get(params.releaseId);
      if (!rel) throw new Error('GitHub release missing');
      const asset = {
        id: nextAssetId++,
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
      const rel = releases.get(releaseId);
      if (!rel) throw new Error('GitHub release missing');
      rel.draft = draft;
      if (draft) {
        revertedReleaseIds.push(releaseId);
      }
      return structuredClone(rel);
    },
    async deleteRelease(releaseId) {
      releases.delete(releaseId);
    },
    async resolveDownloadRedirectUrl(githubDownloadUrl) {
      return githubDownloadUrl.replace(
        'https://github.com/',
        'https://release-assets.githubusercontent.com/'
      );
    },
  };

  return { adapter, releases, revertedReleaseIds, deletedAssetIds };
}

function createInMemoryR2Bucket(): {
  bucket: WorkerR2Bucket;
  objects: Map<string, Uint8Array>;
  uploadPartRaw: (key: string, uploadId: string, partNumber: number, bytes: Uint8Array) => string;
} {
  const objects = new Map<string, Uint8Array>();
  const uploads = new Map<string, { key: string; parts: Map<number, { etag: string; bytes: Uint8Array }> }>();
  let nextUploadSeq = 1;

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

  const bucket: WorkerR2Bucket = {
    async head(key) {
      const bytes = objects.get(key);
      if (!bytes) return null;
      return makeObject(key, bytes);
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
      const uploadId = `r2_up_${nextUploadSeq++}`;
      uploads.set(uploadId, { key, parts: new Map() });
      return {
        key,
        uploadId,
        async uploadPart(partNumber, value) {
          const entry = uploads.get(uploadId);
          if (!entry) throw new Error('Multipart upload not found');
          const bytes =
            value instanceof Uint8Array
              ? new Uint8Array(value)
              : new Uint8Array((value as ArrayBuffer).slice(0));
          const etag = crypto.createHash('md5').update(bytes).digest('hex');
          entry.parts.set(partNumber, { etag, bytes });
          return { partNumber, etag };
        },
        async abort() {
          uploads.delete(uploadId);
        },
        async complete(uploadedParts) {
          const entry = uploads.get(uploadId);
          if (!entry) throw new Error('Multipart upload not found');
          const sorted = [...uploadedParts].sort((a, b) => a.partNumber - b.partNumber);
          const chunks: Uint8Array[] = [];
          let totalLen = 0;
          for (const p of sorted) {
            const stored = entry.parts.get(p.partNumber);
            if (!stored) throw new Error(`Missing R2 part ${p.partNumber}`);
            chunks.push(stored.bytes);
            totalLen += stored.bytes.byteLength;
          }
          const combined = new Uint8Array(totalLen);
          let off = 0;
          for (const c of chunks) {
            combined.set(c, off);
            off += c.byteLength;
          }
          objects.set(key, combined);
          uploads.delete(uploadId);
          return makeObject(key, combined);
        },
      };
    },
    resumeMultipartUpload(key, uploadId) {
      return {
        key,
        uploadId,
        async uploadPart(partNumber, value) {
          const entry = uploads.get(uploadId);
          if (!entry) throw new Error('Multipart upload not found');
          const bytes =
            value instanceof Uint8Array
              ? new Uint8Array(value)
              : new Uint8Array((value as ArrayBuffer).slice(0));
          const etag = crypto.createHash('md5').update(bytes).digest('hex');
          entry.parts.set(partNumber, { etag, bytes });
          return { partNumber, etag };
        },
        async abort() {
          uploads.delete(uploadId);
        },
        async complete(uploadedParts) {
          const entry = uploads.get(uploadId);
          if (!entry) throw new Error('Multipart upload not found');
          const sorted = [...uploadedParts].sort((a, b) => a.partNumber - b.partNumber);
          const chunks: Uint8Array[] = [];
          let totalLen = 0;
          for (const p of sorted) {
            const stored = entry.parts.get(p.partNumber);
            if (!stored) throw new Error(`Missing R2 part ${p.partNumber}`);
            chunks.push(stored.bytes);
            totalLen += stored.bytes.byteLength;
          }
          const combined = new Uint8Array(totalLen);
          let off = 0;
          for (const c of chunks) {
            combined.set(c, off);
            off += c.byteLength;
          }
          objects.set(key, combined);
          uploads.delete(uploadId);
          return makeObject(key, combined);
        },
      };
    },
  };

  return {
    bucket,
    objects,
    uploadPartRaw(key, uploadId, partNumber, bytes) {
      const entry = uploads.get(uploadId);
      if (!entry || entry.key !== key) throw new Error('Upload session not found in mock R2');
      const etag = crypto.createHash('md5').update(bytes).digest('hex');
      entry.parts.set(partNumber, { etag, bytes: new Uint8Array(bytes) });
      return etag;
    },
  };
}

function createServiceAccountAndEs256Env() {
  const { privateKey: rsaPrivatePem } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });
  const rsaPem = rsaPrivatePem.export({ type: 'pkcs8', format: 'pem' }).toString();

  const { privateKey: ecPrivate } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'P-256',
  });
  const ecPrivatePem = ecPrivate.export({ type: 'pkcs8', format: 'pem' }).toString();

  return {
    rsaPem,
    ecPrivatePem,
    serviceAccountJson: JSON.stringify({
      project_id: 'zoya-updates',
      client_email: 'firebase-adminsdk-test@zoya-updates.iam.gserviceaccount.com',
      private_key: rsaPem,
    }),
  };
}

// ---------------------------------------------------------------------------
// 3. Execute End-to-End Phase 1E Tests
// ---------------------------------------------------------------------------
async function runTests() {
  console.log('Running Phase 1E Worker Admin, Releases, Upload, GitHub & FCM tests...');

  const { adapter, collections, counters, resetCounters, setBlockPublishSave } =
    createMockFirestore();
  const githubMock = createInMemoryGitHubAdapter();
  const r2Mock = createInMemoryR2Bucket();
  const { serviceAccountJson, ecPrivatePem } = createServiceAccountAndEs256Env();

  let fakeNowMs = Date.UTC(2026, 11, 11, 12, 0, 0);
  const mockCtx: WorkerExecutionContext = { waitUntil() {} };

  const adminPin = '894512';
  const adminJwtSecret = 'zoya_phase1e_admin_jwt_secret_key_0123456789abcdef';
  const legacyAdminPass = 'ZoyaLegacyAdminPass!2026';
  const licenseEncSecret = 'zoya_phase1e_aes256gcm_secret_key_material_0123456789';
  const githubToken = 'ghp_secret_phase1e_token_never_leak_999';
  const sessionSecret = 'zoya_phase1e_user_session_secret_32bytes_min';

  const env: WorkerEnv = {
    PUBLIC_SITE_URL: 'https://zoyalive.vercel.app',
    ZOYA_ADMIN_PIN: adminPin,
    ADMIN_JWT_SECRET: adminJwtSecret,
    ADMIN_PASSWORD: legacyAdminPass,
    LICENSE_KEY_ENCRYPTION_SECRET: licenseEncSecret,
    ENTITLEMENT_ES256_PRIVATE_KEY: ecPrivatePem,
    ENTITLEMENT_ES256_KEY_ID: 'zoya-es256-2026-test',
    FIREBASE_SERVICE_ACCOUNT_JSON: serviceAccountJson,
    FIREBASE_PROJECT_ID: 'zoya-updates',
    FCM_RELEASE_TOPIC: 'zoya_releases',
    GITHUB_RELEASES_TOKEN: githubToken,
    GITHUB_RELEASES_OWNER: 'riyajul-raja',
    GITHUB_RELEASES_REPO: 'Zoya-Releases',
    SESSION_SECRET: sessionSecret,
    R2_ACCOUNT_ID: 'test-r2-account-id',
    R2_BUCKET_NAME: 'zoya-apks-test',
    R2_ACCESS_KEY_ID: 'test-r2-access-key',
    R2_SECRET_ACCESS_KEY: 'test-r2-secret-key-0123456789abcdef',
    R2_PUBLIC_BASE_URL: 'https://downloads.zoya-cdn.example',
    APK_BUCKET: r2Mock.bucket,
  };

  const sentFcmCalls: Array<{ url: string; body: any }> = [];
  const staleFcmToken = 'fcm_token_stale_unregistered_device_000001';
  const healthyFcmToken = 'fcm_token_healthy_active_device_000002';

  const mockFetchFn = async (
    input: RequestInfo | URL,
    init?: RequestInit
  ): Promise<Response> => {
    const urlStr = typeof input === 'string' ? input : input.toString();

    if (urlStr === 'https://oauth2.googleapis.com/token') {
      return new Response(
        JSON.stringify({
          access_token: 'mock_google_oauth_access_token',
          expires_in: 3600,
          token_type: 'Bearer',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (urlStr.startsWith('https://fcm.googleapis.com/v1/projects/zoya-updates/messages:send')) {
      const parsedBody = init?.body ? JSON.parse(String(init.body)) : {};
      sentFcmCalls.push({ url: urlStr, body: parsedBody });
      if (parsedBody?.message?.token === staleFcmToken) {
        return new Response(
          JSON.stringify({
            error: {
              code: 404,
              status: 'NOT_FOUND',
              message: 'Requested entity was not found.',
              details: [{ errorCode: 'UNREGISTERED' }],
            },
          }),
          { status: 404, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({ name: `projects/zoya-updates/messages/msg_${sentFcmCalls.length}` }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (urlStr === 'https://api.github.com/user') {
      return new Response(JSON.stringify({ login: 'riyajul-raja' }), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'x-oauth-scopes': 'repo, read:user',
        },
      });
    }

    if (urlStr === 'https://api.github.com/repos/riyajul-raja/Zoya-Releases') {
      return new Response(
        JSON.stringify({
          full_name: 'riyajul-raja/Zoya-Releases',
          private: false,
          permissions: { push: true, pull: true, admin: true },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (urlStr.startsWith('https://api.github.com/repos/riyajul-raja/Zoya-Releases/releases')) {
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    throw new Error(`Unexpected external fetch in Phase 1E test: ${urlStr}`);
  };

  const sentLicenseFcmEvents: Array<any> = [];
  const licenseFcmTestSender = async (payload: any) => {
    sentLicenseFcmEvents.push(payload);
    return { ok: true, messageId: `lic_fcm_${sentLicenseFcmEvents.length}` };
  };

  resetWorkerRateLimits();
  clearWorkerFcmCachesForTests();

  // -------------------------------------------------------------------------
  // TEST 1: Pure Web-Standard APK Parser Parity (Stored + Deflate-raw + Errors)
  // -------------------------------------------------------------------------
  {
    const apkStored = buildMinimalSyntheticApk({
      packageName: 'com.riyajul.zoya',
      versionName: '1.0.3',
      versionCode: 103,
      minSdkVersion: 26,
      targetSdkVersion: 35,
      compressManifest: false,
    });
    const apkDeflate = buildMinimalSyntheticApk({
      packageName: 'com.riyajul.zoya',
      versionName: '1.0.3',
      versionCode: 103,
      minSdkVersion: 26,
      targetSdkVersion: 35,
      compressManifest: true,
    });

    const workerStored = await workerParseApkBuffer(apkStored);
    const nodeStored = nodeApkParser.parseApkBuffer(Buffer.from(apkStored));
    assert.deepEqual(workerStored, nodeStored);

    const workerDeflate = await workerParseApkBuffer(apkDeflate);
    const nodeDeflate = nodeApkParser.parseApkBuffer(Buffer.from(apkDeflate));
    assert.deepEqual(workerDeflate, nodeDeflate);
    assert.equal(workerDeflate.packageName, 'com.riyajul.zoya');
    assert.equal(workerDeflate.versionCode, 103);
    assert.equal(workerDeflate.minAndroidVersion, 'Android 8.0 (API 26)+');
    assert.equal(workerDeflate.targetAndroidVersion, 'Android 15.0 (API 35)');

    await assert.rejects(
      () => workerParseApkBuffer(new Uint8Array([0x00, 0x01, 0x02])),
      /too small/i
    );
    console.log('  ✓ Test 1: Pure Web-Standard APK parser matches Node apkParser (Stored + Deflate-raw).');
  }

  // -------------------------------------------------------------------------
  // TEST 2: Admin Auth (Fail-closed, PIN, Legacy Password, Cookies, CSRF, Rate Limit)
  // -------------------------------------------------------------------------
  let adminToken = '';
  let adminCookiePair = '';
  {
    // Missing secret fail-closed
    const failClosedRes = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: adminPin }),
      }),
      { ...env, ZOYA_ADMIN_PIN: '' },
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(failClosedRes.status, 500);
    const failClosedJson = (await failClosedRes.json()) as any;
    assert.equal(failClosedJson.code, 'ADMIN_AUTH_NOT_CONFIGURED');

    // Invalid PIN -> 401
    const badPinRes = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '10.1.0.1' },
        body: JSON.stringify({ pin: '000000' }),
      }),
      env,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(badPinRes.status, 401);

    // Valid PIN -> 200 + HS256 JWT + SameSite=Strict cookie + no wildcard CORS
    const goodPinRes = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/admin/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://zoyalive.vercel.app',
          'cf-connecting-ip': '10.1.0.1',
        },
        body: JSON.stringify({ pin: adminPin }),
      }),
      env,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(goodPinRes.status, 200);
    assert.equal(goodPinRes.headers.get('access-control-allow-origin'), 'https://zoyalive.vercel.app');
    assert.equal(goodPinRes.headers.get('x-frame-options'), 'DENY');
    const setCookie = goodPinRes.headers.get('set-cookie') || '';
    assert.equal(setCookie.includes('zoya_admin_token='), true);
    assert.equal(setCookie.includes('HttpOnly'), true);
    assert.equal(setCookie.includes('SameSite=Strict'), true);
    adminCookiePair = setCookie.split(';')[0];

    const loginJson = (await goodPinRes.json()) as any;
    assert.equal(loginJson.success, true);
    assert.equal(loginJson.user.role, 'admin');
    adminToken = loginJson.token;
    assert.equal(adminToken.split('.').length, 3);

    // Legacy password fallback
    const legacyLoginRes = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '10.1.0.2' },
        body: JSON.stringify({ email: 'riyajulansari113b@gmail.com', password: legacyAdminPass }),
      }),
      env,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(legacyLoginRes.status, 200);

    // Session endpoint unauthenticated & cookie-authenticated
    const unauthSession = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/admin/session'),
      env,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(((await unauthSession.json()) as any).authenticated, false);

    const authSession = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/admin/session', {
        headers: { Cookie: adminCookiePair },
      }),
      env,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    const authSessionJson = (await authSession.json()) as any;
    assert.equal(authSessionJson.authenticated, true);
    assert.equal(authSessionJson.token, adminToken);

    // Cross-origin cookie CSRF block on mutating admin route
    const csrfBlockedRes = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/admin/licenses', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: adminCookiePair,
          Origin: 'https://evil-attacker.example',
        },
        body: JSON.stringify({ customerName: 'Test', customerEmail: 'test@example.com' }),
      }),
      env,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(csrfBlockedRes.status, 403);
    assert.equal(((await csrfBlockedRes.json()) as any).code, 'CSRF_ORIGIN_MISMATCH');

    // Cross-origin logout CSRF block & valid same-origin logout
    const badLogout = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/admin/logout', {
        method: 'POST',
        headers: { Origin: 'https://evil-attacker.example' },
      }),
      env,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(badLogout.status, 403);

    const goodLogout = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/admin/logout', {
        method: 'POST',
        headers: { Origin: 'https://zoyalive.vercel.app' },
      }),
      env,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(goodLogout.status, 200);
    assert.equal((goodLogout.headers.get('set-cookie') || '').includes('Max-Age=0'), true);

    // Rate limiting on /api/admin/login (10/min)
    for (let i = 0; i < 10; i++) {
      await handleWorkerApiRequest(
        new Request('https://zoyalive.vercel.app/api/admin/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '10.9.9.9' },
          body: JSON.stringify({ pin: '111111' }),
        }),
        env,
        mockCtx,
        { firestore: adapter, nowMsFn: () => fakeNowMs }
      );
    }
    const rateLimited = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '10.9.9.9' },
        body: JSON.stringify({ pin: adminPin }),
      }),
      env,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(rateLimited.status, 429);

    console.log('  ✓ Test 2: Admin login, HS256 JWT, fail-closed config, cookie CSRF & rate limits verified.');
  }

  // -------------------------------------------------------------------------
  // TEST 3: Legacy v1.0.2 Release Compatibility + Chunked Upload, Status/Resume & Finalize
  // -------------------------------------------------------------------------
  let v103DraftId = '';
  {
    // Seed legacy v1.0.2 release stored purely in Firestore apk_chunks (no githubDownloadUrl)
    const v102Apk = buildMinimalSyntheticApk({
      packageName: 'com.riyajul.zoya',
      versionName: '1.0.2',
      versionCode: 102,
      compressManifest: true,
    });
    const v102Sha = crypto.createHash('sha256').update(v102Apk).digest('hex');
    const v102StorageKey = '1760000000000-zoya-v1.0.2.apk';
    const v102Id = 'rel_v102_legacy';

    const releasesCol = collections.get('releases') || new Map();
    collections.set('releases', releasesCol);
    releasesCol.set(v102Id, {
      id: v102Id,
      versionName: '1.0.2',
      versionCode: 102,
      applicationId: 'com.riyajul.zoya',
      fileName: 'zoya-v1.0.2.apk',
      fileSize: v102Apk.byteLength,
      fileSizeFormatted: `${v102Apk.byteLength} B`,
      sha256: v102Sha,
      storageKey: v102StorageKey,
      storagePath: `apk_chunks/${v102StorageKey}`,
      chunkCount: 1,
      binaryVerified: true,
      downloadUrl: `/api/releases/download?id=${v102Id}`,
      releaseDate: '2026-10-01',
      releaseNotes: 'Legacy v1.0.2 release',
      minAndroidVersion: 'Android 8.0',
      minSdkVersion: 26,
      targetSdkVersion: 34,
      isPublished: true,
      publishedAt: '2026-10-01T00:00:00.000Z',
      createdAt: '2026-10-01T00:00:00.000Z',
      updatedAt: '2026-10-01T00:00:00.000Z',
    });
    const chunksCol = collections.get('apk_chunks') || new Map();
    collections.set('apk_chunks', chunksCol);
    chunksCol.set(`${v102StorageKey}_chunk_0`, {
      storageKey: v102StorageKey,
      index: 0,
      totalChunks: 1,
      size: v102Apk.byteLength,
      sha256: v102Sha,
      data: v102Apk,
      createdAt: '2026-10-01T00:00:00.000Z',
    });

    // Helper to execute direct-to-R2 multipart upload flow for tests
    const uploadApkViaR2 = async (apkBytes: Uint8Array, fileName: string) => {
      const fullSha = crypto.createHash('sha256').update(apkBytes).digest('hex');
      const initRes = await handleWorkerApiRequest(
        new Request('https://zoyalive.vercel.app/api/admin/upload?phase=r2-init', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${adminToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            fileName,
            fileSize: apkBytes.byteLength,
            sha256: fullSha,
          }),
        }),
        env,
        mockCtx,
        { firestore: adapter, r2Bucket: r2Mock.bucket, nowMsFn: () => fakeNowMs }
      );
      assert.equal(initRes.status, 200);
      const initJson = (await initRes.json()) as any;
      const session = initJson.session;
      const storedSession = collections.get('apk_upload_sessions')!.get(session.uploadSessionId)!;

      const uploadedParts: Array<{ partNumber: number; etag: string; size: number; sha256: string }> = [];
      for (let pn = 1; pn <= session.totalParts; pn++) {
        const start = (pn - 1) * session.partSize;
        const end = Math.min(start + session.partSize, apkBytes.byteLength);
        const slice = apkBytes.subarray(start, end);
        const partSha = crypto.createHash('sha256').update(slice).digest('hex');

        const urlRes = await handleWorkerApiRequest(
          new Request('https://zoyalive.vercel.app/api/admin/upload?phase=r2-part-url', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${adminToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              uploadSessionId: session.uploadSessionId,
              partNumber: pn,
              partSize: slice.byteLength,
              partSha256: partSha,
            }),
          }),
          env,
          mockCtx,
          { firestore: adapter, r2Bucket: r2Mock.bucket, nowMsFn: () => fakeNowMs }
        );
        assert.equal(urlRes.status, 200);
        const urlJson = (await urlRes.json()) as any;
        assert.equal(urlJson.uploadUrl.includes('X-Amz-Signature='), true);

        const etag = r2Mock.uploadPartRaw(
          storedSession.r2ObjectKey,
          storedSession.r2UploadId,
          pn,
          slice
        );

        const recRes = await handleWorkerApiRequest(
          new Request('https://zoyalive.vercel.app/api/admin/upload?phase=r2-part-complete', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${adminToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              uploadSessionId: session.uploadSessionId,
              partNumber: pn,
              etag,
              size: slice.byteLength,
              partSha256: partSha,
            }),
          }),
          env,
          mockCtx,
          { firestore: adapter, r2Bucket: r2Mock.bucket, nowMsFn: () => fakeNowMs }
        );
        assert.equal(recRes.status, 200);
        uploadedParts.push({ partNumber: pn, etag, size: slice.byteLength, sha256: partSha });
      }

      const compositeSha256 = await computeR2CompositePartsSha256(uploadedParts);
      const completeRes = await handleWorkerApiRequest(
        new Request('https://zoyalive.vercel.app/api/admin/upload?phase=r2-complete', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${adminToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            uploadSessionId: session.uploadSessionId,
            sha256: fullSha,
            compositeSha256,
            parts: uploadedParts,
          }),
        }),
        env,
        mockCtx,
        { firestore: adapter, r2Bucket: r2Mock.bucket, nowMsFn: () => fakeNowMs }
      );
      return { completeRes, session, storedSession, fullSha };
    };

    // Legacy v1.0.2 stored ONLY in Firestore apk_chunks -> Worker fails safely (410) with legacy Vercel URL instead of crashing
    const legacyGetRes = await handleWorkerApiRequest(
      new Request(`https://zoyalive.vercel.app/api/releases/download?id=${v102Id}`),
      env,
      mockCtx,
      { firestore: adapter, r2Bucket: r2Mock.bucket, nowMsFn: () => fakeNowMs }
    );
    assert.equal(legacyGetRes.status, 410);
    const legacyJson = (await legacyGetRes.json()) as any;
    assert.equal(legacyJson.code, 'LEGACY_FIRESTORE_CHUNK_DOWNLOAD_UNSUPPORTED_ON_WORKER');
    assert.equal(
      legacyJson.legacyDownloadUrl,
      `https://zoyalive.vercel.app/api/releases/download?id=${v102Id}`
    );

    // Legacy Firestore chunk upload phases are explicitly disabled on Cloudflare Worker (410)
    const legacyChunkRes = await handleWorkerApiRequest(
      new Request(
        'https://zoyalive.vercel.app/api/admin/upload?phase=chunk&storageKey=old&index=0&totalChunks=1',
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}` },
          body: new Uint8Array([0x50, 0x4b, 0x03, 0x04]),
        }
      ),
      env,
      mockCtx,
      { firestore: adapter, r2Bucket: r2Mock.bucket, nowMsFn: () => fakeNowMs }
    );
    assert.equal(legacyChunkRes.status, 410);
    assert.equal(((await legacyChunkRes.json()) as any).code, 'LEGACY_FIRESTORE_UPLOAD_DISABLED_ON_CLOUDFLARE');

    // Capabilities probe advertises direct-to-R2 multipart mode
    const capsRes = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/admin/upload?phase=capabilities', {
        headers: { Authorization: `Bearer ${adminToken}` },
      }),
      env,
      mockCtx,
      { firestore: adapter, r2Bucket: r2Mock.bucket, nowMsFn: () => fakeNowMs }
    );
    assert.equal(capsRes.status, 200);
    const capsJson = (await capsRes.json()) as any;
    assert.equal(capsJson.uploadMode, 'r2_multipart');
    assert.equal(capsJson.r2Configured, true);

    // Upload v1.0.3 APK directly to R2 and verify zero-buffering manifest extraction
    const v103Apk = buildMinimalSyntheticApk({
      packageName: 'com.riyajul.zoya',
      versionName: '1.0.3',
      versionCode: 103,
      compressManifest: true,
      extraPayloadBytes: APK_CHUNK_SIZE * 2 + 1024,
    });
    const { completeRes: finalizeRes, fullSha: fullSha256 } = await uploadApkViaR2(
      v103Apk,
      'zoya-assistant-1.0.3.apk'
    );
    assert.equal(finalizeRes.status, 201);
    const finalizeJson = (await finalizeRes.json()) as any;
    assert.equal(finalizeJson.draft.isPublished, false);
    assert.equal(finalizeJson.draft.versionCode, 103);
    assert.equal(finalizeJson.draft.sha256, fullSha256);
    assert.equal(finalizeJson.draft.storageBackend, 'r2');
    v103DraftId = finalizeJson.draft.id;

    // Draft download must return 404 before publish
    const draftDlRes = await handleWorkerApiRequest(
      new Request(`https://zoyalive.vercel.app/api/releases/download?id=${v103DraftId}`),
      env,
      mockCtx,
      { firestore: adapter, r2Bucket: r2Mock.bucket, nowMsFn: () => fakeNowMs }
    );
    assert.equal(draftDlRes.status, 404);

    // Reject wrong package name and downgrade during R2 complete (and auto-clean R2 object!)
    const badPkgApk = buildMinimalSyntheticApk({
      packageName: 'com.evil.clone',
      versionName: '9.9.9',
      versionCode: 999,
      compressManifest: false,
    });
    const badPkgOut = await uploadApkViaR2(badPkgApk, 'clone.apk');
    assert.equal(badPkgOut.completeRes.status, 400);
    assert.equal(r2Mock.objects.has(badPkgOut.storedSession.r2ObjectKey), false);

    const downgradeApk = buildMinimalSyntheticApk({
      packageName: 'com.riyajul.zoya',
      versionName: '1.0.2',
      versionCode: 102,
      compressManifest: false,
    });
    const downgradeOut = await uploadApkViaR2(downgradeApk, 'zoya-downgrade.apk');
    assert.equal(downgradeOut.completeRes.status, 409);
    assert.equal(r2Mock.objects.has(downgradeOut.storedSession.r2ObjectKey), false);

    console.log('  ✓ Test 3: Direct-to-R2 multipart upload, range manifest parsing, legacy 410 safety & validations verified.');

    // -------------------------------------------------------------------------
    // TEST 4: Device Registration, GitHub Read-Only Test, R2 Publish, Topic-First FCM & Rollback
    // -------------------------------------------------------------------------
    // Register two FCM devices
    const regHealthy = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/devices/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: healthyFcmToken,
          platform: 'android',
          appVersion: '1.0.2',
          versionCode: 102,
        }),
      }),
      env,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(regHealthy.status, 200);

    await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/devices/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: staleFcmToken }),
      }),
      env,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );

    // GitHub read-only check endpoints (pass + unconfigured fail + secret redaction)
    const ghUnauth = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/admin/github-test'),
      env,
      mockCtx,
      { firestore: adapter, fetchFn: mockFetchFn, nowMsFn: () => fakeNowMs }
    );
    assert.equal(ghUnauth.status, 401);

    for (const ghPath of [
      '/api/admin/github-test',
      '/api/admin/releases/github-test',
      '/api/admin/releases?action=github-test',
    ]) {
      const ghRes = await handleWorkerApiRequest(
        new Request(`https://zoyalive.vercel.app${ghPath}`, {
          headers: { Authorization: `Bearer ${adminToken}` },
        }),
        env,
        mockCtx,
        { firestore: adapter, fetchFn: mockFetchFn, nowMsFn: () => fakeNowMs }
      );
      assert.equal(ghRes.status, 200);
      const ghJson = (await ghRes.json()) as any;
      assert.equal(ghJson.status, 'PASS');
      assert.equal(ghJson.pass, true);
      assert.equal(ghJson.owner, 'riyajul-raja');
      assert.equal(ghJson.repo, 'Zoya-Releases');
      assert.equal(JSON.stringify(ghJson).includes(githubToken), false);
    }

    // Happy-path R2 publish v1.0.3 with metadata-only GitHub tag sync + topic-first FCM release push
    sentFcmCalls.length = 0;
    const pubRes = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/admin/publish', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ draftId: v103DraftId, releaseNotes: 'Cloudflare R2 Free-tier build' }),
      }),
      env,
      mockCtx,
      {
        firestore: adapter,
        r2Bucket: r2Mock.bucket,
        fetchFn: mockFetchFn,
        nowMsFn: () => fakeNowMs,
        githubAdapter: githubMock.adapter,
      }
    );
    assert.equal(pubRes.status, 200);
    const pubJson = (await pubRes.json()) as any;
    assert.equal(pubJson.success, true);
    assert.equal(pubJson.release.isPublished, true);
    assert.equal(pubJson.release.githubTagName, 'v1.0.3-b103');
    assert.equal(pubJson.release.storageBackend, 'r2');
    // Topic-first FCM: 1 topic call, zero per-device fan-out!
    assert.equal(pubJson.notification.sent, true);
    assert.equal(pubJson.notification.devicesTargeted, 0);
    assert.equal(sentFcmCalls.length, 1);
    assert.equal(sentFcmCalls[0].body.message.topic, 'zoya_releases');
    // Metadata-only GitHub tag sync: zero binary assets uploaded through Worker!
    const createdGhRel = Array.from(githubMock.releases.values()).find(
      (r) => r.tag_name === 'v1.0.3-b103'
    );
    assert.ok(createdGhRel);
    assert.equal(createdGhRel!.draft, false);
    assert.equal(createdGhRel!.assets.length, 0);

    // Public endpoints reflect v1.0.3 cleanly and strip internal R2/GitHub/storage keys
    const latestRes = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/releases/latest'),
      env,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(latestRes.status, 200);
    assert.equal(latestRes.headers.get('access-control-allow-origin'), '*');
    const latestJson = (await latestRes.json()) as any;
    assert.equal(latestJson.published, true);
    assert.equal(latestJson.release.versionCode, 103);
    assert.equal(latestJson.release.githubDownloadUrl, undefined);
    assert.equal(latestJson.release.githubReleaseId, undefined);
    assert.equal(latestJson.release.storageKey, undefined);
    assert.equal(latestJson.release.r2ObjectKey, undefined);
    assert.equal(latestJson.release.r2BucketName, undefined);

    const manifestRes = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/releases/manifest'),
      env,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(manifestRes.status, 200);
    const manifestJson = (await manifestRes.json()) as any;
    assert.equal(manifestJson.latestRelease.versionCode, 103);

    // R2 public CDN 302 redirect on /api/releases/download?id=...
    const r2DlRes = await handleWorkerApiRequest(
      new Request(`https://zoyalive.vercel.app/api/releases/download?id=${v103DraftId}`),
      env,
      mockCtx,
      { firestore: adapter, r2Bucket: r2Mock.bucket, nowMsFn: () => fakeNowMs }
    );
    assert.equal(r2DlRes.status, 302);
    assert.equal(
      r2DlRes.headers.get('location')?.startsWith('https://downloads.zoya-cdn.example/'),
      true
    );

    // Preserved GitHub-backed release download continues to 302 redirect cleanly
    const ghOnlyId = 'rel_existing_github_101';
    releasesCol.set(ghOnlyId, {
      id: ghOnlyId,
      versionName: '1.0.1',
      versionCode: 101,
      applicationId: 'com.riyajul.zoya',
      fileName: 'zoya-assistant-1.0.1.apk',
      fileSize: 123456,
      fileSizeFormatted: '120.6 KB',
      sha256: 'a'.repeat(64),
      storageKey: 'legacy_gh_101',
      storageBackend: 'github',
      githubDownloadUrl:
        'https://github.com/riyajul-raja/Zoya-Releases/releases/download/v1.0.1-b101/zoya-assistant-1.0.1.apk',
      binaryVerified: true,
      downloadUrl: `/api/releases/download?id=${ghOnlyId}`,
      releaseDate: '2026-09-01',
      releaseNotes: 'Existing GitHub release',
      minAndroidVersion: 'Android 8.0',
      minSdkVersion: 26,
      targetSdkVersion: 34,
      isPublished: true,
      publishedAt: '2026-09-01T00:00:00.000Z',
      createdAt: '2026-09-01T00:00:00.000Z',
      updatedAt: '2026-09-01T00:00:00.000Z',
    });
    const ghDlRes = await handleWorkerApiRequest(
      new Request(`https://zoyalive.vercel.app/api/releases/download?id=${ghOnlyId}`),
      env,
      mockCtx,
      {
        firestore: adapter,
        nowMsFn: () => fakeNowMs,
        githubAdapter: githubMock.adapter,
      }
    );
    assert.equal(ghDlRes.status, 302);
    assert.equal(
      ghDlRes.headers.get('location'),
      'https://release-assets.githubusercontent.com/riyajul-raja/Zoya-Releases/releases/download/v1.0.1-b101/zoya-assistant-1.0.1.apk'
    );

    // Reverse compensation test: R2 upload v1.0.4 + Firestore commit failure -> revertGitHubReleaseToDraft + lock released
    const v104Apk = buildMinimalSyntheticApk({
      packageName: 'com.riyajul.zoya',
      versionName: '1.0.4',
      versionCode: 104,
      compressManifest: true,
    });
    const up104Out = await uploadApkViaR2(v104Apk, 'zoya-assistant-1.0.4.apk');
    assert.equal(up104Out.completeRes.status, 201);
    const v104DraftId = ((await up104Out.completeRes.json()) as any).draft.id;

    setBlockPublishSave(true, v104DraftId);
    const compPubRes = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/admin/publish', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ draftId: v104DraftId }),
      }),
      env,
      mockCtx,
      {
        firestore: adapter,
        r2Bucket: r2Mock.bucket,
        fetchFn: mockFetchFn,
        nowMsFn: () => fakeNowMs,
        githubAdapter: githubMock.adapter,
      }
    );
    setBlockPublishSave(false);
    assert.equal(compPubRes.status, 503);
    assert.equal(githubMock.revertedReleaseIds.length >= 1, true);
    const revertedGhId = githubMock.revertedReleaseIds[githubMock.revertedReleaseIds.length - 1];
    assert.equal(githubMock.releases.get(revertedGhId)?.draft, true);
    assert.equal(collections.get('releases')!.get(v104DraftId)!.isPublished, false);
    assert.equal(collections.get('release_locks')?.has(v104DraftId) ?? false, false);

    // Admin releases list + delete draft cleans up R2 object
    const listAdminRel = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/admin/releases', {
        headers: { Authorization: `Bearer ${adminToken}` },
      }),
      env,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(listAdminRel.status, 200);
    const listAdminJson = (await listAdminRel.json()) as any;
    assert.equal(listAdminJson.fcmStatus.configured, true);
    assert.equal(listAdminJson.releases.length, 4);

    const del104 = await handleWorkerApiRequest(
      new Request(`https://zoyalive.vercel.app/api/admin/releases/${v104DraftId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${adminToken}` },
      }),
      env,
      mockCtx,
      { firestore: adapter, r2Bucket: r2Mock.bucket, nowMsFn: () => fakeNowMs }
    );
    assert.equal(del104.status, 200);
    assert.equal(collections.get('releases')!.has(v104DraftId), false);
    assert.equal(r2Mock.objects.has(up104Out.storedSession.r2ObjectKey), false);

    console.log('  ✓ Test 4: Device registration, GitHub check, R2 publish, topic-first FCM & reverse compensation verified.');
  }

  // -------------------------------------------------------------------------
  // TEST 5: Manual FCM Notifications & Dedup (/api/admin/notify & ?action=notify)
  // -------------------------------------------------------------------------
  {
    const badNotify = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/admin/notify', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ title: 'x'.repeat(61), message: 'Hello' }),
      }),
      env,
      mockCtx,
      { firestore: adapter, fetchFn: mockFetchFn, nowMsFn: () => fakeNowMs }
    );
    assert.equal(badNotify.status, 400);

    const goodNotify = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/admin/notify', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ title: 'Maintenance Notice', message: 'Everything is healthy!' }),
      }),
      env,
      mockCtx,
      { firestore: adapter, fetchFn: mockFetchFn, nowMsFn: () => fakeNowMs }
    );
    assert.equal(goodNotify.status, 200);
    const notifyJson = (await goodNotify.json()) as any;
    assert.equal(notifyJson.success, true);

    // Duplicate send within 60s via ?action=notify alias -> 409 Conflict
    const dupNotify = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/admin/releases?action=notify', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ title: 'Maintenance Notice', message: 'Everything is healthy!' }),
      }),
      env,
      mockCtx,
      { firestore: adapter, fetchFn: mockFetchFn, nowMsFn: () => fakeNowMs }
    );
    assert.equal(dupNotify.status, 409);

    console.log('  ✓ Test 5: Manual FCM dispatch, /admin/notify & ?action=notify aliases & 60s dedup verified.');
  }

  // -------------------------------------------------------------------------
  // TEST 6: Admin License Management + Device FCM Registration + User/Admin Unbind & Revoke Push
  // -------------------------------------------------------------------------
  {
    // 6a. Create owner license for riyajulansari113b@gmail.com
    const createRes = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/admin/licenses', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          customerName: 'Riyajul',
          customerEmail: 'riyajulansari113b@gmail.com',
          licenseType: 'Lifetime',
        }),
      }),
      env,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(createRes.status, 201);
    const createJson = (await createRes.json()) as any;
    const ownerLicId = createJson.license.id;
    const ownerKey = createJson.generatedKey;
    assert.equal(createJson.license.status, 'unactivated');

    // Reveal key strictly requires POST (GET is rejected with 405)
    const getRevealRes = await handleWorkerApiRequest(
      new Request(`https://zoyalive.vercel.app/api/admin/licenses/${ownerLicId}/key`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${adminToken}` },
      }),
      env,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(getRevealRes.status, 405);

    const revealRes = await handleWorkerApiRequest(
      new Request(`https://zoyalive.vercel.app/api/admin/licenses/${ownerLicId}/key`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}` },
      }),
      env,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(revealRes.status, 200);
    assert.equal(((await revealRes.json()) as any).licenseKey, ownerKey);

    // Reject FCM token registration before activation
    const preActFcm = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/licenses/fcm/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          licenseKey: ownerKey,
          deviceId: 'android_realme_p1_5g_rmx3870_verified_01',
          fcmToken: 'fcm_device_owner_token_value_123456',
        }),
      }),
      env,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(preActFcm.status, 403);
    assert.equal(((await preActFcm.json()) as any).code, 'LICENSE_UNACTIVATED');

    // Activate license on Realme P1 5G (RMX3870)
    const actRes = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/licenses/activate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          licenseKey: ownerKey,
          deviceInfo: {
            deviceId: 'android_realme_p1_5g_rmx3870_verified_01',
            deviceModel: 'realme RMX3870',
            androidVersion: '15',
            appVersion: '1.0.3',
          },
        }),
      }),
      env,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(actRes.status, 200);

    // Register device FCM token on active bound device
    const regFcmRes = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/licenses/fcm/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          licenseKey: ownerKey,
          deviceId: 'android_realme_p1_5g_rmx3870_verified_01',
          fcmToken: 'fcm_device_owner_token_value_123456',
        }),
      }),
      env,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(regFcmRes.status, 200);
    assert.equal(((await regFcmRes.json()) as any).registered, true);

    // List licenses must strip deviceFcmToken
    const adminListRes = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/admin/licenses', {
        headers: { Authorization: `Bearer ${adminToken}` },
      }),
      env,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(adminListRes.status, 200);
    const adminListText = await adminListRes.text();
    assert.equal(adminListText.includes('fcm_device_owner_token_value'), false);

    // 6b. User self-service unbind triggers post-commit license_unbound FCM push
    const userSub = 'google_sub_owner_1';
    const usersCol = collections.get('users') || new Map();
    collections.set('users', usersCol);
    usersCol.set(userSub, {
      id: userSub,
      googleSub: userSub,
      email: 'riyajulansari113b@gmail.com',
      emailVerified: true,
      name: 'Riyajul',
      picture: 'https://lh3.googleusercontent.com/a/test',
      provider: 'google',
      createdAt: new Date(fakeNowMs).toISOString(),
      lastLoginAt: new Date(fakeNowMs).toISOString(),
    });
    const sid = 'phase1e_user_sid_1234567890abcdef_01';
    const sessionsCol = collections.get('user_sessions') || new Map();
    collections.set('user_sessions', sessionsCol);
    sessionsCol.set(await hashSessionId(sid), {
      sessionIdHash: await hashSessionId(sid),
      userSub,
      email: 'riyajulansari113b@gmail.com',
      createdAt: new Date(fakeNowMs).toISOString(),
      expiresAt: new Date(fakeNowMs + 3600_000).toISOString(),
      lastSeenAt: new Date(fakeNowMs).toISOString(),
      revoked: false,
      userAgentHash: null,
    });
    const signedUserCookie = await signSessionCookieValue(sid, sessionSecret);

    sentLicenseFcmEvents.length = 0;
    const userUnbindRes = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/account/license/unbind', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `${USER_SESSION_COOKIE_NAME}=${signedUserCookie}`,
          Origin: 'https://zoyalive.vercel.app',
        },
        body: JSON.stringify({ licenseId: ownerLicId }),
      }),
      env,
      mockCtx,
      {
        firestore: adapter,
        nowMsFn: () => fakeNowMs,
        licenseFcmTestSender,
      }
    );
    assert.equal(userUnbindRes.status, 200);
    assert.equal(sentLicenseFcmEvents.length, 1);
    assert.equal(sentLicenseFcmEvents[0].eventType, 'license_unbound');
    assert.equal(sentLicenseFcmEvents[0].data.initiatedBy, 'user');
    assert.equal(sentLicenseFcmEvents[0].data.deviceId, 'android_realme_p1_5g_rmx3870_verified_01');
    assert.equal(sentLicenseFcmEvents[0].data.bindingVersion, '1');

    // 6c. Admin restore_device restores verified canonical owner Realme P1 5G binding
    const restoreRes = await handleWorkerApiRequest(
      new Request(`https://zoyalive.vercel.app/api/admin/licenses/${ownerLicId}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          action: 'restore_device',
          deviceId: 'android_realme_p1_5g_rmx3870_verified_01',
          expectedDeviceModel: 'Realme P1 5G',
          reason: 'Restore after self-service test',
        }),
      }),
      env,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(restoreRes.status, 200);
    const restoreJson = (await restoreRes.json()) as any;
    assert.equal(restoreJson.license.status, 'active');
    assert.equal(restoreJson.license.linkedDevice.deviceModel, 'Realme P1 5G');

    // Re-register FCM token -> then Admin Rebind -> triggers license_unbound with initiatedBy='admin' & does NOT set user cooldown
    await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/licenses/fcm/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          licenseKey: ownerKey,
          deviceId: 'android_realme_p1_5g_rmx3870_verified_01',
          fcmToken: 'fcm_device_owner_token_value_abcdef',
        }),
      }),
      env,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );

    sentLicenseFcmEvents.length = 0;
    const adminRebindRes = await handleWorkerApiRequest(
      new Request(`https://zoyalive.vercel.app/api/admin/licenses/${ownerLicId}`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          action: 'rebind',
          reason: 'Owner phone upgrade test',
        }),
      }),
      env,
      mockCtx,
      {
        firestore: adapter,
        nowMsFn: () => fakeNowMs,
        licenseFcmTestSender,
      }
    );
    assert.equal(adminRebindRes.status, 200);
    assert.equal(sentLicenseFcmEvents.length, 1);
    assert.equal(sentLicenseFcmEvents[0].eventType, 'license_unbound');
    assert.equal(sentLicenseFcmEvents[0].data.initiatedBy, 'admin');

    // Activate on new phone -> register FCM -> Admin Revoke -> triggers license_revoked push
    await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/licenses/activate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          licenseKey: ownerKey,
          deviceInfo: {
            deviceId: 'android_pixel_9_pro_new_002',
            deviceModel: 'Pixel 9 Pro',
          },
        }),
      }),
      env,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/licenses/fcm/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          licenseKey: ownerKey,
          deviceId: 'android_pixel_9_pro_new_002',
          fcmToken: 'fcm_device_pixel9_token_value_987654',
        }),
      }),
      env,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );

    sentLicenseFcmEvents.length = 0;
    const revokeRes = await handleWorkerApiRequest(
      new Request(`https://zoyalive.vercel.app/api/admin/licenses/${ownerLicId}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          action: 'revoke',
          reason: 'Chargeback test',
        }),
      }),
      env,
      mockCtx,
      {
        firestore: adapter,
        nowMsFn: () => fakeNowMs,
        licenseFcmTestSender,
      }
    );
    assert.equal(revokeRes.status, 200);
    const revokeJson = (await revokeRes.json()) as any;
    assert.equal(revokeJson.license.status, 'revoked');
    assert.equal(sentLicenseFcmEvents.length, 1);
    assert.equal(sentLicenseFcmEvents[0].eventType, 'license_revoked');
    assert.equal(sentLicenseFcmEvents[0].data.deviceId, 'android_pixel_9_pro_new_002');

    // Subsequent FCM registration on revoked license -> 403 LICENSE_REVOKED
    const revokedFcm = await handleWorkerApiRequest(
      new Request('https://zoyalive.vercel.app/api/licenses/fcm/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          licenseKey: ownerKey,
          deviceId: 'android_pixel_9_pro_new_002',
          fcmToken: 'fcm_device_pixel9_token_value_987654',
        }),
      }),
      env,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(revokedFcm.status, 403);
    assert.equal(((await revokedFcm.json()) as any).code, 'LICENSE_REVOKED');

    console.log('  ✓ Test 6: Admin license CRUD, FCM token binding, restore_device & unbind/revoke push verified.');
  }

  console.log('\nAll Phase 1E Worker Admin, Releases, GitHub & FCM tests passed!');
}

runTests().catch((err) => {
  console.error('Phase 1E Worker Tests FAILED:', err);
  process.exit(1);
});
