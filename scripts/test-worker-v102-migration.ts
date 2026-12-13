/**
 * Verification test suite for safe in-place V1.02 legacy APK migration to GitHub Releases.
 *
 * Run with: npm run cf:test:v102-migration
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import type { WorkerFirestoreAdapter } from '../server/worker/firestore/adapter';
import type {
  GitHubReleaseRecord,
  GitHubReleasesAdapter,
} from '../server/worker/releases/githubReleases';
import { APK_CHUNK_SIZE } from '../server/worker/releases/storage';
import { handleWorkerApiRequest } from '../server/worker/router';
import type { WorkerEnv, WorkerExecutionContext } from '../server/worker/types';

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

function buildSyntheticApk(params: {
  packageName: string;
  versionName: string;
  versionCode: number;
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
      { nameIdx: 7, rawValueIdx: -1, dataType: 0x10, dataValue: 26 },
      { nameIdx: 8, rawValueIdx: -1, dataType: 0x10, dataValue: 35 },
    ],
  });

  const xmlBody = Buffer.concat([stringPool, manifestStart, usesSdkStart]);
  const xmlHeader = Buffer.alloc(8);
  xmlHeader.writeUInt16LE(0x0003, 0);
  xmlHeader.writeUInt16LE(8, 2);
  xmlHeader.writeUInt32LE(8 + xmlBody.length, 4);
  const axml = Buffer.concat([xmlHeader, xmlBody]);

  const compressedManifest = zlib.deflateRawSync(axml);
  const entries: Array<{ name: string; method: number; uncomp: Buffer; comp: Buffer }> = [
    {
      name: 'AndroidManifest.xml',
      method: 8,
      uncomp: axml,
      comp: compressedManifest,
    },
  ];

  if (params.extraPayloadBytes && params.extraPayloadBytes > 0) {
    const pad = Buffer.alloc(params.extraPayloadBytes, 0x5a);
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

function createMockFirestore(): {
  adapter: WorkerFirestoreAdapter;
  collections: Map<string, Map<string, Record<string, any>>>;
  setBlockMigrationCommit: (block: boolean) => void;
} {
  const collections = new Map<string, Map<string, Record<string, any>>>();
  let blockMigrationCommit = false;
  const getCol = (name: string) => {
    let col = collections.get(name);
    if (!col) {
      col = new Map();
      collections.set(name, col);
    }
    return col;
  };
  const cloneVal = (v: any) => structuredClone(v);

  const adapter: WorkerFirestoreAdapter = {
    kind: 'firestore-rest',
    configured: true,
    backendType: 'test-mock',
    projectId: 'zoya-updates',
    databaseId: '(default)',
    client: null as any,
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
      return {
        exists: Boolean(data),
        id: docId,
        data: data ? cloneVal(data) : undefined,
      };
    },
    async batchGetDocuments(refs) {
      return refs.map((ref) => {
        const data = getCol(ref.collectionName).get(ref.docId);
        return {
          exists: Boolean(data),
          id: ref.docId,
          data: data ? cloneVal(data) : undefined,
        };
      });
    },
    async queryDocumentsEq(collectionName, field, value, maxResults) {
      const matches: Array<{ id: string; data: Record<string, any> }> = [];
      for (const [id, data] of getCol(collectionName).entries()) {
        if (data[field] === value) {
          matches.push({ id, data: cloneVal(data) });
          if (maxResults !== undefined && matches.length >= maxResults) {
            break;
          }
        }
      }
      return matches;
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
      const stagedWrites: Array<() => void> = [];
      const result = await fn({
        async get(collectionName, docId) {
          const data = getCol(collectionName).get(docId);
          return {
            exists: Boolean(data),
            id: docId,
            data: data ? cloneVal(data) : undefined,
          };
        },
        set(collectionName, docId, data, options) {
          if (
            blockMigrationCommit &&
            collectionName === 'releases' &&
            data.storageBackend === 'github'
          ) {
            throw new Error('Simulated Firestore transaction failure during migration');
          }
          stagedWrites.push(() => {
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
      for (const commit of stagedWrites) commit();
      return result;
    },
  };

  return {
    adapter,
    collections,
    setBlockMigrationCommit: (block: boolean) => {
      blockMigrationCommit = block;
    },
  };
}

function createInMemoryGitHubAdapter(): {
  adapter: GitHubReleasesAdapter;
  releases: Map<number, GitHubReleaseRecord>;
  assetBlobs: Map<number, Uint8Array>;
  revertedReleaseIds: number[];
  deletedAssetIds: number[];
} {
  let nextReleaseId = 9101;
  let nextAssetId = 7101;
  const releases = new Map<number, GitHubReleaseRecord>();
  const assetBlobs = new Map<number, Uint8Array>();
  const revertedReleaseIds: number[] = [];
  const deletedAssetIds: number[] = [];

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
    let off = 0;
    for (const p of parts) {
      merged.set(p, off);
      off += p.byteLength;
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
      const rec: GitHubReleaseRecord = {
        id,
        tag_name: params.tagName,
        name: params.name,
        draft: true,
        prerelease: false,
        assets: [],
      };
      releases.set(id, rec);
      return structuredClone(rec);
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
        browser_download_url: `https://github.com/riyajul-raja/Zoya-Releases/releases/download/${rel.tag_name}/${params.assetName}`,
        content_type: 'application/vnd.android.package-archive',
      };
      rel.assets.push(asset);
      return structuredClone(asset);
    },
    async uploadReleaseAssetStream(params) {
      const rel = releases.get(params.releaseId)!;
      const bytes = await readAll(params.bodyStream);
      const assetId = nextAssetId++;
      assetBlobs.set(assetId, bytes);
      const asset = {
        id: assetId,
        name: params.assetName,
        size: bytes.byteLength,
        state: 'uploaded',
        browser_download_url: `https://github.com/riyajul-raja/Zoya-Releases/releases/download/${rel.tag_name}/${params.assetName}`,
        content_type: 'application/vnd.android.package-archive',
      };
      rel.assets.push(asset);
      return structuredClone(asset);
    },
    async resolveDraftAssetRangeUrl(assetId) {
      return `https://objects.githubusercontent.com/migration-range/${assetId}`;
    },
    async readAssetByteRange(rangeUrl, offset, length) {
      const id = Number(rangeUrl.split('/').pop() || '0');
      const blob = assetBlobs.get(id);
      if (!blob) throw new Error(`Asset blob ${id} not found`);
      return new Uint8Array(blob.subarray(offset, Math.min(blob.byteLength, offset + length)));
    },
    async setReleaseDraftState(releaseId, draft) {
      const rel = releases.get(releaseId)!;
      rel.draft = draft;
      if (draft) {
        revertedReleaseIds.push(releaseId);
      }
      return structuredClone(rel);
    },
    async deleteRelease(releaseId) {
      const rel = releases.get(releaseId);
      if (rel) {
        for (const a of rel.assets) assetBlobs.delete(a.id);
      }
      releases.delete(releaseId);
    },
    async openAssetDownloadStream(input) {
      const blob = input.githubAssetId ? assetBlobs.get(input.githubAssetId) : undefined;
      if (!blob) {
        throw new Error('Asset blob missing');
      }
      const body =
        input.method === 'HEAD'
          ? null
          : new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new Uint8Array(blob));
                controller.close();
              },
            });
      return {
        status: 200,
        body,
        contentLength: String(blob.byteLength),
        contentRange: null,
        acceptRanges: 'bytes',
        etag: '"v102-migrated-etag"',
        contentType: 'application/vnd.android.package-archive',
        resolvedUrl: input.githubDownloadUrl || '',
      };
    },
  };

  return { adapter, releases, assetBlobs, revertedReleaseIds, deletedAssetIds };
}

async function runTests() {
  console.log('Running Zoya V1.02 In-Place GitHub Releases Migration Verification Tests...');

  const { privateKey: rsaKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const serviceAccountJson = JSON.stringify({
    project_id: 'zoya-updates',
    client_email: 'firebase-adminsdk-test@zoya-updates.iam.gserviceaccount.com',
    private_key: rsaKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  });

  const adminPin = '246810';
  const env: WorkerEnv = {
    ZOYA_ENVIRONMENT: 'production',
    PUBLIC_SITE_URL: 'https://zoya.voicehq.workers.dev',
    ZOYA_ADMIN_PIN: adminPin,
    ADMIN_JWT_SECRET: 'zoya_migration_admin_jwt_secret_0123456789abcdef',
    FIREBASE_SERVICE_ACCOUNT_JSON: serviceAccountJson,
    FIREBASE_PROJECT_ID: 'zoya-updates',
    FIRESTORE_DATABASE_ID: '(default)',
    FCM_RELEASE_TOPIC: 'zoya_releases',
    GITHUB_RELEASES_OWNER: 'riyajul-raja',
    GITHUB_RELEASES_REPO: 'Zoya-Releases',
    GITHUB_RELEASES_TOKEN: 'ghp_migrationTestToken1234567890abcdef',
  };

  const mockCtx: WorkerExecutionContext = { waitUntil() {} };
  const fakeNowMs = Date.UTC(2026, 11, 12, 16, 30, 0);
  const { adapter, collections, setBlockMigrationCommit } = createMockFirestore();
  const githubMock = createInMemoryGitHubAdapter();

  const v102ReleaseId = 'rel_1796360245262_v42yx';
  const v102Apk = buildSyntheticApk({
    packageName: 'com.riyajul.zoya',
    versionName: '1.0.2',
    versionCode: 50,
    extraPayloadBytes: APK_CHUNK_SIZE + 512,
  });
  const v102Sha256 = crypto.createHash('sha256').update(v102Apk).digest('hex');

  const relCol = new Map<string, Record<string, any>>();
  collections.set('releases', relCol);

  const originalV102Record = {
    id: v102ReleaseId,
    versionName: '1.0.2',
    versionCode: 50,
    applicationId: 'com.riyajul.zoya',
    fileName: 'zoya ai.apk',
    fileSize: v102Apk.byteLength,
    fileSizeFormatted: '0.50 MB',
    sha256: v102Sha256,
    storageKey: '1796360245262-zoya_ai.apk',
    storageBackend: 'firestore_chunks',
    chunkCount: 55,
    binaryVerified: true,
    downloadUrl: `/api/releases/download?id=${v102ReleaseId}`,
    releaseDate: '2026-12-04',
    releaseNotes: 'Official Zoya v1.0.2 release',
    minAndroidVersion: 'Android 8.0',
    minSdkVersion: 26,
    targetSdkVersion: 35,
    isPublished: true,
    publishedAt: '2026-12-04T04:58:46.759Z',
    createdAt: '2026-12-04T04:57:25.262Z',
    updatedAt: '2026-12-04T04:58:46.759Z',
  };
  relCol.set(v102ReleaseId, structuredClone(originalV102Record));

  // Unrelated historical release to verify zero side effects
  const unrelatedRecord = {
    id: 'rel_1795000000000_old01',
    versionName: '1.0.1',
    versionCode: 49,
    applicationId: 'com.riyajul.zoya',
    fileName: 'zoya-1.0.1.apk',
    fileSize: 25_000_000,
    fileSizeFormatted: '23.84 MB',
    sha256: 'e'.repeat(64),
    storageKey: '1795000000000-zoya-1.0.1.apk',
    storageBackend: 'firestore_chunks',
    chunkCount: 48,
    binaryVerified: true,
    downloadUrl: '/api/releases/download?id=rel_1795000000000_old01',
    releaseDate: '2026-11-20',
    releaseNotes: 'Previous release',
    minAndroidVersion: 'Android 8.0',
    isPublished: true,
    publishedAt: '2026-11-20T00:00:00.000Z',
    createdAt: '2026-11-20T00:00:00.000Z',
    updatedAt: '2026-11-20T00:00:00.000Z',
  };
  relCol.set(unrelatedRecord.id, structuredClone(unrelatedRecord));

  // Login Admin
  const loginRes = await handleWorkerApiRequest(
    new Request('https://zoya.voicehq.workers.dev/api/admin/login', {
      method: 'POST',
      headers: {
        Origin: 'https://zoya.voicehq.workers.dev',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ pin: adminPin }),
    }),
    env,
    mockCtx,
    { firestore: adapter, nowMsFn: () => fakeNowMs }
  );
  assert.equal(loginRes.status, 200);
  const adminToken = ((await loginRes.json()) as any).token as string;
  assert.ok(adminToken);

  // 1. Pre-migration: download returns 410, and normal monotonic upload blocks versionCode 50 (409)
  const preDlRes = await handleWorkerApiRequest(
    new Request(`https://zoya.voicehq.workers.dev/api/releases/download?id=${v102ReleaseId}`),
    env,
    mockCtx,
    { firestore: adapter, githubAdapter: githubMock.adapter, nowMsFn: () => fakeNowMs }
  );
  assert.equal(preDlRes.status, 410);

  const blockedNormalUpload = await handleWorkerApiRequest(
    new Request('https://zoya.voicehq.workers.dev/api/admin/upload?phase=github-stream', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'x-filename': 'zoya ai.apk',
        'x-file-size': String(v102Apk.byteLength),
        'x-file-sha256': v102Sha256,
        'x-version-name': '1.0.2',
        'x-version-code': '50',
      },
      body: toBody(v102Apk),
    }),
    env,
    mockCtx,
    { firestore: adapter, githubAdapter: githubMock.adapter, nowMsFn: () => fakeNowMs }
  );
  assert.equal(blockedNormalUpload.status, 409);
  assert.equal(((await blockedNormalUpload.json()) as any).code, 'VERSION_CODE_NOT_MONOTONIC');

  // 2. Migration guardrails: auth, invalid ID, non-existent ID, checksum/size/version mismatches
  const unauthRes = await handleWorkerApiRequest(
    new Request(`https://zoya.voicehq.workers.dev/api/admin/releases/${v102ReleaseId}/migrate-github`, {
      method: 'POST',
    }),
    env,
    mockCtx,
    { firestore: adapter, githubAdapter: githubMock.adapter, nowMsFn: () => fakeNowMs }
  );
  assert.equal(unauthRes.status, 401);

  const badIdRes = await handleWorkerApiRequest(
    new Request('https://zoya.voicehq.workers.dev/api/admin/releases/bad%20id/migrate-github', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
    }),
    env,
    mockCtx,
    { firestore: adapter, githubAdapter: githubMock.adapter, nowMsFn: () => fakeNowMs }
  );
  assert.equal(badIdRes.status, 400);
  assert.equal(((await badIdRes.json()) as any).code, 'INVALID_RELEASE_ID');

  const checksumMismatchRes = await handleWorkerApiRequest(
    new Request(`https://zoya.voicehq.workers.dev/api/admin/releases/${v102ReleaseId}/migrate-github`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'x-filename': 'zoya ai.apk',
        'x-file-size': String(v102Apk.byteLength),
        'x-file-sha256': 'f'.repeat(64),
        'x-version-name': '1.0.2',
        'x-version-code': '50',
      },
      body: toBody(v102Apk),
    }),
    env,
    mockCtx,
    { firestore: adapter, githubAdapter: githubMock.adapter, nowMsFn: () => fakeNowMs }
  );
  assert.equal(checksumMismatchRes.status, 409);
  assert.equal(((await checksumMismatchRes.json()) as any).code, 'MIGRATION_CHECKSUM_MISMATCH');
  assert.equal(githubMock.releases.size, 0, 'Checksum mismatch must abort before touching GitHub');

  const sizeMismatchRes = await handleWorkerApiRequest(
    new Request(`https://zoya.voicehq.workers.dev/api/admin/releases/${v102ReleaseId}/migrate-github`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'x-filename': 'zoya ai.apk',
        'x-file-size': String(v102Apk.byteLength + 1),
        'x-file-sha256': v102Sha256,
        'x-version-name': '1.0.2',
        'x-version-code': '50',
      },
      body: toBody(v102Apk),
    }),
    env,
    mockCtx,
    { firestore: adapter, githubAdapter: githubMock.adapter, nowMsFn: () => fakeNowMs }
  );
  assert.equal(sizeMismatchRes.status, 409);
  assert.equal(((await sizeMismatchRes.json()) as any).code, 'MIGRATION_SIZE_MISMATCH');

  const verMismatchRes = await handleWorkerApiRequest(
    new Request(`https://zoya.voicehq.workers.dev/api/admin/releases/${v102ReleaseId}/migrate-github`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'x-filename': 'zoya ai.apk',
        'x-file-size': String(v102Apk.byteLength),
        'x-file-sha256': v102Sha256,
        'x-version-name': '1.0.3',
        'x-version-code': '50',
      },
      body: toBody(v102Apk),
    }),
    env,
    mockCtx,
    { firestore: adapter, githubAdapter: githubMock.adapter, nowMsFn: () => fakeNowMs }
  );
  assert.equal(verMismatchRes.status, 409);
  assert.equal(((await verMismatchRes.json()) as any).code, 'MIGRATION_VERSION_MISMATCH');

  // 3. Rollback compensation when Firestore commit fails: reverts GitHub release to draft and leaves Firestore untouched
  setBlockMigrationCommit(true);
  const rollbackRes = await handleWorkerApiRequest(
    new Request(`https://zoya.voicehq.workers.dev/api/admin/releases/${v102ReleaseId}/migrate-github`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'x-filename': 'zoya ai.apk',
        'x-file-size': String(v102Apk.byteLength),
        'x-file-sha256': v102Sha256,
        'x-version-name': '1.0.2',
        'x-version-code': '50',
      },
      body: toBody(v102Apk),
    }),
    env,
    mockCtx,
    { firestore: adapter, githubAdapter: githubMock.adapter, nowMsFn: () => fakeNowMs }
  );
  setBlockMigrationCommit(false);
  assert.equal(rollbackRes.status, 503);
  assert.equal(githubMock.revertedReleaseIds.length, 1);
  assert.equal(
    githubMock.releases.get(githubMock.revertedReleaseIds[0])?.draft,
    true,
    'Failed Firestore commit must revert GitHub release back to draft'
  );
  assert.deepEqual(
    relCol.get(v102ReleaseId),
    originalV102Record,
    'Failed migration must leave Firestore record completely unchanged'
  );

  // 4. Successful in-place migration of V1.02 (rel_1796360245262_v42yx)
  let fcmCalled = false;
  const migrateRes = await handleWorkerApiRequest(
    new Request(`https://zoya.voicehq.workers.dev/api/admin/releases/${v102ReleaseId}/migrate-github`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'x-filename': 'zoya ai.apk',
        'x-file-size': String(v102Apk.byteLength),
        'x-file-sha256': v102Sha256,
        'x-version-name': '1.0.2',
        'x-version-code': '50',
      },
      body: toBody(v102Apk),
    }),
    env,
    mockCtx,
    {
      firestore: adapter,
      githubAdapter: githubMock.adapter,
      nowMsFn: () => fakeNowMs,
      fetchFn: async (input) => {
        const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (u.includes('fcm.googleapis.com')) {
          fcmCalled = true;
        }
        throw new Error(`Unexpected external fetch during migration: ${u}`);
      },
    }
  );
  assert.equal(migrateRes.status, 200);
  const migrateJson = (await migrateRes.json()) as any;
  assert.equal(migrateJson.success, true);
  assert.equal(fcmCalled, false, 'Migration must NOT send duplicate FCM notifications');

  // Verify Firestore releases collection cardinality and unrelated record preservation
  assert.equal(relCol.size, 2, 'Migration must not create any new release document');
  assert.deepEqual(
    relCol.get(unrelatedRecord.id),
    unrelatedRecord,
    'Unrelated release records must stay untouched'
  );

  // Verify every preserved V1.02 field & minimal GitHub metadata addition
  const migratedRecord = relCol.get(v102ReleaseId)!;
  assert.equal(migratedRecord.id, v102ReleaseId);
  assert.equal(migratedRecord.versionName, originalV102Record.versionName);
  assert.equal(migratedRecord.versionCode, originalV102Record.versionCode);
  assert.equal(migratedRecord.applicationId, originalV102Record.applicationId);
  assert.equal(migratedRecord.fileName, originalV102Record.fileName);
  assert.equal(migratedRecord.fileSize, originalV102Record.fileSize);
  assert.equal(migratedRecord.sha256, originalV102Record.sha256);
  assert.equal(migratedRecord.storageKey, originalV102Record.storageKey);
  assert.equal(migratedRecord.chunkCount, originalV102Record.chunkCount);
  assert.equal(migratedRecord.downloadUrl, originalV102Record.downloadUrl);
  assert.equal(migratedRecord.releaseDate, originalV102Record.releaseDate);
  assert.equal(migratedRecord.releaseNotes, originalV102Record.releaseNotes);
  assert.equal(migratedRecord.publishedAt, originalV102Record.publishedAt);
  assert.equal(migratedRecord.createdAt, originalV102Record.createdAt);
  assert.equal(migratedRecord.isPublished, true);

  assert.equal(migratedRecord.storageBackend, 'github');
  assert.equal(migratedRecord.binaryVerified, true);
  assert.equal(migratedRecord.githubTagName, 'v1.0.2-b50');
  assert.equal(typeof migratedRecord.githubReleaseId, 'number');
  assert.equal(typeof migratedRecord.githubAssetId, 'number');
  assert.equal(
    migratedRecord.githubDownloadUrl,
    'https://github.com/riyajul-raja/Zoya-Releases/releases/download/v1.0.2-b50/zoya-assistant-1.0.2.apk'
  );

  const ghRel = githubMock.releases.get(migratedRecord.githubReleaseId);
  assert.ok(ghRel);
  assert.equal(ghRel!.draft, false);
  assert.equal(ghRel!.assets.length, 1);
  assert.equal(ghRel!.assets[0].size, v102Apk.byteLength);

  // 5. Idempotency: duplicate migration is blocked (409 ALREADY_MIGRATED_TO_GITHUB)
  const dupMigrateRes = await handleWorkerApiRequest(
    new Request(`https://zoya.voicehq.workers.dev/api/admin/releases/${v102ReleaseId}/migrate-github`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'x-filename': 'zoya ai.apk',
        'x-file-size': String(v102Apk.byteLength),
        'x-file-sha256': v102Sha256,
        'x-version-name': '1.0.2',
        'x-version-code': '50',
      },
      body: toBody(v102Apk),
    }),
    env,
    mockCtx,
    { firestore: adapter, githubAdapter: githubMock.adapter, nowMsFn: () => fakeNowMs }
  );
  assert.equal(dupMigrateRes.status, 409);
  assert.equal(((await dupMigrateRes.json()) as any).code, 'ALREADY_MIGRATED_TO_GITHUB');

  // 6. Post-migration: manifest unchanged & /api/releases/download streams exact V1.02 APK bytes
  const manifestRes = await handleWorkerApiRequest(
    new Request('https://zoya.voicehq.workers.dev/api/releases/manifest'),
    env,
    mockCtx,
    { firestore: adapter, nowMsFn: () => fakeNowMs }
  );
  assert.equal(manifestRes.status, 200);
  const manifestJson = (await manifestRes.json()) as any;
  assert.equal(manifestJson.latestRelease.downloadUrl, `/api/releases/download?id=${v102ReleaseId}`);
  assert.equal(manifestJson.latestRelease.versionName, '1.0.2');
  assert.equal(manifestJson.latestRelease.versionCode, 50);
  assert.equal(manifestJson.latestRelease.sha256, v102Sha256);
  assert.equal(manifestJson.publishedAt, '2026-12-04T04:58:46.759Z');

  const postDlRes = await handleWorkerApiRequest(
    new Request(`https://zoya.voicehq.workers.dev/api/releases/download?id=${v102ReleaseId}`),
    env,
    mockCtx,
    { firestore: adapter, githubAdapter: githubMock.adapter, nowMsFn: () => fakeNowMs }
  );
  assert.equal(postDlRes.status, 200);
  assert.equal(postDlRes.headers.get('content-type'), 'application/vnd.android.package-archive');
  assert.equal(postDlRes.headers.get('content-disposition'), 'attachment; filename="zoya_ai.apk"');
  assert.equal(postDlRes.headers.get('x-release-id'), v102ReleaseId);
  assert.equal(postDlRes.headers.get('x-release-sha256'), v102Sha256);
  const downloadedBytes = new Uint8Array(await postDlRes.arrayBuffer());
  assert.equal(downloadedBytes.byteLength, v102Apk.byteLength);
  assert.equal(
    crypto.createHash('sha256').update(downloadedBytes).digest('hex'),
    v102Sha256
  );

  console.log('\n✅ All V1.02 In-Place GitHub Releases Migration Verification Tests PASSED!');
}

runTests().catch((err) => {
  console.error('\n❌ V1.02 Migration Verification Tests FAILED:', err);
  process.exit(1);
});
