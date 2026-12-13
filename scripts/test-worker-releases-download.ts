/**
 * Regression test suite for the Cloudflare Worker APK Download Pipeline
 * (GitHub Releases asset streaming, manifest compatibility, missing assets,
 * GitHub upstream errors, SSRF protection, secret redaction, and invalid release IDs).
 *
 * Run with: npm run cf:test:releases-download
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { WorkerFirestoreAdapter } from '../server/worker/firestore/adapter';
import type { FetchLike } from '../server/worker/firestore/auth';
import { handleWorkerApiRequest } from '../server/worker/router';
import type { WorkerEnv, WorkerExecutionContext } from '../server/worker/types';

function createMockFirestore(): {
  adapter: WorkerFirestoreAdapter;
  collections: Map<string, Map<string, Record<string, any>>>;
} {
  const collections = new Map<string, Map<string, Record<string, any>>>();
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

  return { adapter, collections };
}

function makeApkBytes(label: string, size = 4096): { bytes: Uint8Array; sha256: string } {
  const bytes = new Uint8Array(size);
  bytes.set([0x50, 0x4b, 0x03, 0x04], 0); // ZIP / APK magic header
  const encoded = new TextEncoder().encode(label);
  bytes.set(encoded, 4);
  for (let i = 4 + encoded.length; i < size; i++) {
    bytes[i] = (i * 31 + encoded.length) & 0xff;
  }
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  return { bytes, sha256 };
}

function createStreamResponse(
  bytes: Uint8Array,
  init: { status?: number; headers?: Record<string, string> } = {}
): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const mid = Math.floor(bytes.byteLength / 2);
      controller.enqueue(bytes.subarray(0, mid));
      controller.enqueue(bytes.subarray(mid));
      controller.close();
    },
  });
  return new Response(stream, {
    status: init.status ?? 200,
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(bytes.byteLength),
      'Accept-Ranges': 'bytes',
      ...(init.headers || {}),
    },
  });
}

async function runTests() {
  console.log('Running Zoya Worker APK Download Pipeline Regression Tests...');

  const mockCtx: WorkerExecutionContext = { waitUntil() {} };
  const fakeNowMs = Date.UTC(2026, 11, 12, 16, 0, 0);
  const githubToken = 'ghp_testSecretTokenDownloadPipeline1234567890';
  const baseEnv: WorkerEnv = {
    ZOYA_ENVIRONMENT: 'production',
    GITHUB_RELEASES_OWNER: 'riyajul-raja',
    GITHUB_RELEASES_REPO: 'Zoya-Releases',
    GITHUB_RELEASES_TOKEN: githubToken,
  };

  const { adapter, collections } = createMockFirestore();
  const relCol = new Map<string, Record<string, any>>();
  collections.set('releases', relCol);

  const apkV103 = makeApkBytes('zoya-v1.0.3-production', 8192);
  const apkV104AssetOnly = makeApkBytes('zoya-v1.0.4-asset-id-only', 6144);

  // Seed releases in Firestore
  relCol.set('rel_gh_v103', {
    id: 'rel_gh_v103',
    versionName: '1.0.3',
    versionCode: 103,
    applicationId: 'com.riyajul.zoya',
    fileName: 'zoya ai 1.0.3.apk',
    fileSize: apkV103.bytes.byteLength,
    fileSizeFormatted: '8.00 KB',
    sha256: apkV103.sha256,
    storageKey: '1796500000000-zoya-1.0.3.apk',
    storageBackend: 'github',
    githubReleaseId: 50003,
    githubAssetId: 70003,
    githubTagName: 'v1.0.3-b103',
    githubDownloadUrl:
      'https://github.com/riyajul-raja/Zoya-Releases/releases/download/v1.0.3-b103/zoya-assistant-1.0.3.apk',
    binaryVerified: true,
    downloadUrl: '/api/releases/download?id=rel_gh_v103',
    releaseDate: '2026-12-12',
    releaseNotes: 'GitHub Releases streamed production release',
    minAndroidVersion: 'Android 8.0',
    minSdkVersion: 26,
    targetSdkVersion: 35,
    isPublished: true,
    publishedAt: '2026-12-12T10:00:00.000Z',
    createdAt: '2026-12-12T09:55:00.000Z',
    updatedAt: '2026-12-12T10:00:00.000Z',
  });

  relCol.set('rel_gh_asset_only', {
    id: 'rel_gh_asset_only',
    versionName: '1.0.4-rc1',
    versionCode: 102,
    applicationId: 'com.riyajul.zoya',
    fileName: 'zoya-assistant-1.0.4-rc1.apk',
    fileSize: apkV104AssetOnly.bytes.byteLength,
    fileSizeFormatted: '6.00 KB',
    sha256: apkV104AssetOnly.sha256,
    storageKey: '1796500000001-zoya-1.0.4.apk',
    storageBackend: 'github',
    githubReleaseId: 50004,
    githubAssetId: 70004,
    githubTagName: 'v1.0.4-b102',
    binaryVerified: true,
    downloadUrl: '/api/releases/download?id=rel_gh_asset_only',
    releaseDate: '2026-12-12',
    releaseNotes: 'Asset ID API streaming release',
    minAndroidVersion: 'Android 8.0',
    isPublished: true,
    publishedAt: '2026-12-12T09:00:00.000Z',
    createdAt: '2026-12-12T08:55:00.000Z',
    updatedAt: '2026-12-12T09:00:00.000Z',
  });

  relCol.set('rel_legacy_v102', {
    id: 'rel_legacy_v102',
    versionName: '1.0.2',
    versionCode: 50,
    applicationId: 'com.riyajul.zoya',
    fileName: 'zoya ai.apk',
    fileSize: 28_821_513,
    fileSizeFormatted: '27.49 MB',
    sha256: '11694956f01032779417799df31173eaaa5fd00736853d88165fe50501cc7a04',
    storageKey: 'legacy_v102_chunks',
    storageBackend: 'firestore_chunks',
    chunkCount: 55,
    binaryVerified: true,
    downloadUrl: '/api/releases/download?id=rel_legacy_v102',
    releaseDate: '2026-12-04',
    releaseNotes: 'Legacy Firestore chunk release',
    minAndroidVersion: 'Android 8.0',
    isPublished: true,
    publishedAt: '2026-12-04T04:58:46.759Z',
    createdAt: '2026-12-04T04:57:25.262Z',
    updatedAt: '2026-12-04T04:58:46.759Z',
  });

  relCol.set('rel_unpublished_draft', {
    id: 'rel_unpublished_draft',
    versionName: '1.0.5',
    versionCode: 105,
    applicationId: 'com.riyajul.zoya',
    fileName: 'zoya-assistant-1.0.5.apk',
    fileSize: apkV103.bytes.byteLength,
    fileSizeFormatted: '8.00 KB',
    sha256: apkV103.sha256,
    storageKey: 'draft_105',
    storageBackend: 'github',
    githubReleaseId: 50005,
    githubAssetId: 70005,
    githubDownloadUrl:
      'https://github.com/riyajul-raja/Zoya-Releases/releases/download/v1.0.5-b105/zoya-assistant-1.0.5.apk',
    binaryVerified: true,
    downloadUrl: '/api/releases/download?id=rel_unpublished_draft',
    releaseDate: '',
    releaseNotes: '',
    minAndroidVersion: 'Android 8.0',
    isPublished: false,
    createdAt: '2026-12-12T11:00:00.000Z',
    updatedAt: '2026-12-12T11:00:00.000Z',
  });

  relCol.set('rel_bad_host', {
    id: 'rel_bad_host',
    versionName: '1.0.1',
    versionCode: 40,
    applicationId: 'com.riyajul.zoya',
    fileName: 'zoya-bad.apk',
    fileSize: 1024,
    fileSizeFormatted: '1.00 KB',
    sha256: 'a'.repeat(64),
    storageKey: 'bad_host',
    storageBackend: 'github',
    githubDownloadUrl: 'https://evil.example.com/malicious.apk',
    binaryVerified: true,
    downloadUrl: '/api/releases/download?id=rel_bad_host',
    releaseDate: '2026-12-01',
    releaseNotes: 'Bad host test',
    minAndroidVersion: 'Android 8.0',
    isPublished: true,
    publishedAt: '2026-12-01T00:00:00.000Z',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  });

  // =========================================================================
  // TEST 1: Successful GET, HEAD, Range (206), Default Latest, & Manifest Compatibility
  // =========================================================================
  {
    const seenRequests: Array<{ url: string; method: string; headers: Headers }> = [];
    const mockFetch: FetchLike = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method || 'GET').toUpperCase();
      const reqHeaders = new Headers(init?.headers);
      seenRequests.push({ url, method, headers: reqHeaders });

      if (
        url ===
        'https://github.com/riyajul-raja/Zoya-Releases/releases/download/v1.0.3-b103/zoya-assistant-1.0.3.apk'
      ) {
        assert.equal(reqHeaders.get('authorization'), null, 'Public github.com hop must not send Authorization');
        return new Response(null, {
          status: 302,
          headers: {
            Location:
              'https://release-assets.githubusercontent.com/github-production-release-asset-123/zoya-assistant-1.0.3.apk?sig=ok',
          },
        });
      }

      if (url.startsWith('https://release-assets.githubusercontent.com/github-production-release-asset-123/')) {
        assert.equal(reqHeaders.get('authorization'), null, 'CDN hop must never receive Authorization');
        const range = reqHeaders.get('range');
        if (range === 'bytes=0-1023') {
          const slice = apkV103.bytes.subarray(0, 1024);
          return createStreamResponse(slice, {
            status: 206,
            headers: {
              'Content-Range': `bytes 0-1023/${apkV103.bytes.byteLength}`,
              ETag: '"gh-v103-etag"',
            },
          });
        }
        if (method === 'HEAD') {
          return new Response(null, {
            status: 200,
            headers: {
              'Content-Length': String(apkV103.bytes.byteLength),
              'Accept-Ranges': 'bytes',
              ETag: '"gh-v103-etag"',
            },
          });
        }
        return createStreamResponse(apkV103.bytes, {
          status: 200,
          headers: { ETag: '"gh-v103-etag"' },
        });
      }

      throw new Error(`Unexpected URL in Test 1: ${url}`);
    };

    // 1a. Manifest compatibility check -> downloadUrl works directly
    const manifestRes = await handleWorkerApiRequest(
      new Request('https://zoya.voicehq.workers.dev/api/releases/manifest'),
      baseEnv,
      mockCtx,
      { firestore: adapter, fetchFn: mockFetch, nowMsFn: () => fakeNowMs }
    );
    assert.equal(manifestRes.status, 200);
    const manifestJson = (await manifestRes.json()) as any;
    assert.equal(manifestJson.latestRelease.downloadUrl, '/api/releases/download?id=rel_gh_v103');

    // 1b. GET download by explicit manifest downloadUrl
    const dlRes = await handleWorkerApiRequest(
      new Request(`https://zoya.voicehq.workers.dev${manifestJson.latestRelease.downloadUrl}`),
      baseEnv,
      mockCtx,
      { firestore: adapter, fetchFn: mockFetch, nowMsFn: () => fakeNowMs }
    );
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.headers.get('content-type'), 'application/vnd.android.package-archive');
    assert.equal(
      dlRes.headers.get('content-disposition'),
      'attachment; filename="zoya_ai_1.0.3.apk"'
    );
    assert.equal(dlRes.headers.get('content-length'), String(apkV103.bytes.byteLength));
    assert.equal(dlRes.headers.get('accept-ranges'), 'bytes');
    assert.equal(dlRes.headers.get('etag'), '"gh-v103-etag"');
    assert.equal(dlRes.headers.get('x-release-id'), 'rel_gh_v103');
    assert.equal(dlRes.headers.get('x-release-version'), '1.0.3');
    assert.equal(dlRes.headers.get('x-release-sha256'), apkV103.sha256);
    assert.equal(dlRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(dlRes.headers.get('access-control-allow-origin'), '*');
    assert.equal(dlRes.headers.get('cache-control'), 'public, max-age=300');

    const bodyBytes = new Uint8Array(await dlRes.arrayBuffer());
    assert.equal(bodyBytes.byteLength, apkV103.bytes.byteLength);
    assert.equal(
      crypto.createHash('sha256').update(bodyBytes).digest('hex'),
      apkV103.sha256
    );

    // 1c. HEAD download returns 200 with headers and empty body
    const headRes = await handleWorkerApiRequest(
      new Request('https://zoya.voicehq.workers.dev/api/releases/download?id=rel_gh_v103', {
        method: 'HEAD',
      }),
      baseEnv,
      mockCtx,
      { firestore: adapter, fetchFn: mockFetch, nowMsFn: () => fakeNowMs }
    );
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get('content-type'), 'application/vnd.android.package-archive');
    assert.equal(headRes.headers.get('content-length'), String(apkV103.bytes.byteLength));
    assert.equal((await headRes.arrayBuffer()).byteLength, 0);

    // 1d. Range request (206 Partial Content) for resumable Android downloads
    const rangeRes = await handleWorkerApiRequest(
      new Request('https://zoya.voicehq.workers.dev/api/releases/download?id=rel_gh_v103', {
        headers: { Range: 'bytes=0-1023' },
      }),
      baseEnv,
      mockCtx,
      { firestore: adapter, fetchFn: mockFetch, nowMsFn: () => fakeNowMs }
    );
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get('content-range'), `bytes 0-1023/${apkV103.bytes.byteLength}`);
    assert.equal(rangeRes.headers.get('content-length'), '1024');
    const rangeBytes = new Uint8Array(await rangeRes.arrayBuffer());
    assert.equal(rangeBytes.byteLength, 1024);
    assert.deepEqual(rangeBytes, apkV103.bytes.subarray(0, 1024));

    // 1e. Default latest download without ?id uses no-store Cache-Control and resolves latest published
    const defaultRes = await handleWorkerApiRequest(
      new Request('https://zoya.voicehq.workers.dev/api/releases/download'),
      baseEnv,
      mockCtx,
      { firestore: adapter, fetchFn: mockFetch, nowMsFn: () => fakeNowMs }
    );
    assert.equal(defaultRes.status, 200);
    assert.equal(defaultRes.headers.get('x-release-id'), 'rel_gh_v103');
    assert.equal(defaultRes.headers.get('cache-control'), 'no-store, no-cache, must-revalidate');
    assert.equal((await defaultRes.arrayBuffer()).byteLength, apkV103.bytes.byteLength);

    console.log('  ✓ Test 1: Successful GET, HEAD, Range (206), default latest, and manifest download compatibility verified.');
  }

  // =========================================================================
  // TEST 2: Authenticated githubAssetId API Streaming & Private-Repo Fallback (No Token Leak)
  // =========================================================================
  {
    const cdnAuthHeaders: Array<string | null> = [];
    const apiAuthHeaders: Array<string | null> = [];
    const mockFetch: FetchLike = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const reqHeaders = new Headers(init?.headers);

      // Asset-only release -> hits GitHub API asset endpoint
      if (url === 'https://api.github.com/repos/riyajul-raja/Zoya-Releases/releases/assets/70004') {
        apiAuthHeaders.push(reqHeaders.get('authorization'));
        assert.equal(reqHeaders.get('accept'), 'application/octet-stream');
        return new Response(null, {
          status: 302,
          headers: {
            Location: 'https://objects.githubusercontent.com/signed-asset-70004/zoya-1.0.4.apk?token=signed',
          },
        });
      }

      if (url.startsWith('https://objects.githubusercontent.com/signed-asset-70004/')) {
        cdnAuthHeaders.push(reqHeaders.get('authorization'));
        return createStreamResponse(apkV104AssetOnly.bytes, { status: 200 });
      }

      // Private-repo fallback: public githubDownloadUrl returns 404 -> falls back to authenticated githubAssetId 70003
      if (
        url ===
        'https://github.com/riyajul-raja/Zoya-Releases/releases/download/v1.0.3-b103/zoya-assistant-1.0.3.apk'
      ) {
        return new Response('Not Found', { status: 404 });
      }

      if (url === 'https://api.github.com/repos/riyajul-raja/Zoya-Releases/releases/assets/70003') {
        apiAuthHeaders.push(reqHeaders.get('authorization'));
        return new Response(null, {
          status: 302,
          headers: {
            Location: 'https://objects.githubusercontent.com/signed-asset-70003/zoya-1.0.3.apk?token=signed',
          },
        });
      }

      if (url.startsWith('https://objects.githubusercontent.com/signed-asset-70003/')) {
        cdnAuthHeaders.push(reqHeaders.get('authorization'));
        return createStreamResponse(apkV103.bytes, { status: 200 });
      }

      throw new Error(`Unexpected URL in Test 2: ${url}`);
    };

    const assetOnlyRes = await handleWorkerApiRequest(
      new Request('https://zoya.voicehq.workers.dev/api/releases/download?id=rel_gh_asset_only'),
      baseEnv,
      mockCtx,
      { firestore: adapter, fetchFn: mockFetch, nowMsFn: () => fakeNowMs }
    );
    assert.equal(assetOnlyRes.status, 200);
    const assetOnlyBytes = new Uint8Array(await assetOnlyRes.arrayBuffer());
    assert.equal(
      crypto.createHash('sha256').update(assetOnlyBytes).digest('hex'),
      apkV104AssetOnly.sha256
    );

    const privateFallbackRes = await handleWorkerApiRequest(
      new Request('https://zoya.voicehq.workers.dev/api/releases/download?id=rel_gh_v103'),
      baseEnv,
      mockCtx,
      { firestore: adapter, fetchFn: mockFetch, nowMsFn: () => fakeNowMs }
    );
    assert.equal(privateFallbackRes.status, 200);
    const fallbackBytes = new Uint8Array(await privateFallbackRes.arrayBuffer());
    assert.equal(
      crypto.createHash('sha256').update(fallbackBytes).digest('hex'),
      apkV103.sha256
    );

    assert.equal(apiAuthHeaders.length, 2);
    assert.ok(apiAuthHeaders.every((h) => h === `Bearer ${githubToken}`));
    assert.equal(cdnAuthHeaders.length, 2);
    assert.ok(cdnAuthHeaders.every((h) => h === null), 'Authorization header must NEVER be forwarded to CDN');

    console.log('  ✓ Test 2: Authenticated githubAssetId streaming and private-repo fallback verified without token leakage.');
  }

  // =========================================================================
  // TEST 3: Missing Asset on GitHub (404) & Legacy Firestore-Chunk Release (410, Zero External Redirect URLs)
  // =========================================================================
  {
    const notFoundFetch: FetchLike = async () => new Response('Not Found', { status: 404 });

    // 3a. Asset deleted/missing on GitHub (both public URL and API return 404) -> HTTP 404
    const missingGhAssetRes = await handleWorkerApiRequest(
      new Request('https://zoya.voicehq.workers.dev/api/releases/download?id=rel_gh_v103'),
      baseEnv,
      mockCtx,
      { firestore: adapter, fetchFn: notFoundFetch, nowMsFn: () => fakeNowMs }
    );
    assert.equal(missingGhAssetRes.status, 404);
    const missingJson = (await missingGhAssetRes.json()) as any;
    assert.equal(missingJson.success, false);
    assert.equal(missingJson.code, 'GITHUB_ASSET_NOT_FOUND');

    // 3b. Legacy Firestore-chunk-only release (like production v1.0.2) -> HTTP 410 without any legacy download URL
    const legacyRes = await handleWorkerApiRequest(
      new Request('https://zoya.voicehq.workers.dev/api/releases/download?id=rel_legacy_v102'),
      baseEnv,
      mockCtx,
      { firestore: adapter, fetchFn: notFoundFetch, nowMsFn: () => fakeNowMs }
    );
    assert.equal(legacyRes.status, 410);
    const legacyJson = (await legacyRes.json()) as any;
    assert.equal(legacyJson.success, false);
    assert.equal(legacyJson.code, 'LEGACY_FIRESTORE_CHUNK_DOWNLOAD_UNSUPPORTED_ON_WORKER');
    assert.equal(legacyJson.releaseId, 'rel_legacy_v102');
    assert.equal(legacyJson.legacyDownloadUrl, undefined);
    assert.equal(JSON.stringify(legacyJson).includes('https://'), false);
    assert.equal(JSON.stringify(legacyJson).includes('http://'), false);

    // 3c. Asset-ID-only release when GITHUB_RELEASES_TOKEN is not configured -> HTTP 503
    const noTokenRes = await handleWorkerApiRequest(
      new Request('https://zoya.voicehq.workers.dev/api/releases/download?id=rel_gh_asset_only'),
      { ...baseEnv, GITHUB_RELEASES_TOKEN: '' },
      mockCtx,
      { firestore: adapter, fetchFn: notFoundFetch, nowMsFn: () => fakeNowMs }
    );
    assert.equal(noTokenRes.status, 503);
    assert.equal(((await noTokenRes.json()) as any).code, 'GITHUB_STORAGE_NOT_CONFIGURED');

    console.log('  ✓ Test 3: Missing GitHub asset (404), legacy Firestore-chunk release (410, zero external URLs), and missing token (503) verified.');
  }

  // =========================================================================
  // TEST 4: GitHub Upstream Errors (500, 503, 401/403, Network Error, SSRF Redirect Block, Bad Stored URL)
  // =========================================================================
  {
    // 4a. GitHub HTTP 500 -> Worker 502 GITHUB_UPSTREAM_ERROR
    const gh500Res = await handleWorkerApiRequest(
      new Request('https://zoya.voicehq.workers.dev/api/releases/download?id=rel_gh_v103'),
      baseEnv,
      mockCtx,
      {
        firestore: adapter,
        fetchFn: async () => new Response('Internal Server Error', { status: 500 }),
        nowMsFn: () => fakeNowMs,
      }
    );
    assert.equal(gh500Res.status, 502);
    assert.equal(((await gh500Res.json()) as any).code, 'GITHUB_UPSTREAM_ERROR');

    // 4b. GitHub HTTP 503 -> Worker 503 GITHUB_UPSTREAM_ERROR
    const gh503Res = await handleWorkerApiRequest(
      new Request('https://zoya.voicehq.workers.dev/api/releases/download?id=rel_gh_v103'),
      baseEnv,
      mockCtx,
      {
        firestore: adapter,
        fetchFn: async () => new Response('Service Unavailable', { status: 503 }),
        nowMsFn: () => fakeNowMs,
      }
    );
    assert.equal(gh503Res.status, 503);
    assert.equal(((await gh503Res.json()) as any).code, 'GITHUB_UPSTREAM_ERROR');

    // 4c. GitHub HTTP 401/403 -> Worker 502 GITHUB_AUTH_FAILED & token redacted
    const gh401Res = await handleWorkerApiRequest(
      new Request('https://zoya.voicehq.workers.dev/api/releases/download?id=rel_gh_asset_only'),
      baseEnv,
      mockCtx,
      {
        firestore: adapter,
        fetchFn: async () => new Response(`Bad credentials for ${githubToken}`, { status: 401 }),
        nowMsFn: () => fakeNowMs,
      }
    );
    assert.equal(gh401Res.status, 502);
    const gh401Text = await gh401Res.text();
    assert.equal(JSON.parse(gh401Text).code, 'GITHUB_AUTH_FAILED');
    assert.equal(gh401Text.includes(githubToken), false, 'GitHub token must never leak in error response');

    // 4d. Network failure -> Worker 502 GITHUB_UPSTREAM_ERROR & token redacted
    const ghNetRes = await handleWorkerApiRequest(
      new Request('https://zoya.voicehq.workers.dev/api/releases/download?id=rel_gh_v103'),
      baseEnv,
      mockCtx,
      {
        firestore: adapter,
        fetchFn: async () => {
          throw new Error(`Socket hang up with ${githubToken}`);
        },
        nowMsFn: () => fakeNowMs,
      }
    );
    assert.equal(ghNetRes.status, 502);
    const ghNetText = await ghNetRes.text();
    assert.equal(JSON.parse(ghNetText).code, 'GITHUB_UPSTREAM_ERROR');
    assert.equal(ghNetText.includes(githubToken), false, 'GitHub token must be redacted from network errors');

    // 4e. SSRF redirect to non-allowlisted host -> Worker 502 GITHUB_REDIRECT_HOST_BLOCKED
    const ssrfRes = await handleWorkerApiRequest(
      new Request('https://zoya.voicehq.workers.dev/api/releases/download?id=rel_gh_v103'),
      baseEnv,
      mockCtx,
      {
        firestore: adapter,
        fetchFn: async () =>
          new Response(null, {
            status: 302,
            headers: { Location: 'https://attacker.example.com/fake.apk' },
          }),
        nowMsFn: () => fakeNowMs,
      }
    );
    assert.equal(ssrfRes.status, 502);
    assert.equal(((await ssrfRes.json()) as any).code, 'GITHUB_REDIRECT_HOST_BLOCKED');

    // 4f. Non-allowlisted githubDownloadUrl stored in Firestore -> Worker 502 INVALID_GITHUB_DOWNLOAD_URL
    let badHostFetchCalled = false;
    const badHostRes = await handleWorkerApiRequest(
      new Request('https://zoya.voicehq.workers.dev/api/releases/download?id=rel_bad_host'),
      baseEnv,
      mockCtx,
      {
        firestore: adapter,
        fetchFn: async () => {
          badHostFetchCalled = true;
          return new Response('should not happen', { status: 200 });
        },
        nowMsFn: () => fakeNowMs,
      }
    );
    assert.equal(badHostRes.status, 502);
    assert.equal(((await badHostRes.json()) as any).code, 'INVALID_GITHUB_DOWNLOAD_URL');
    assert.equal(badHostFetchCalled, false, 'Non-allowlisted URL must be blocked before calling fetch');

    console.log('  ✓ Test 4: GitHub 500/503/401/network errors, secret redaction, and SSRF allowlist blocking verified.');
  }

  // =========================================================================
  // TEST 5: Invalid Release IDs (400), Non-Existent IDs (404), Unpublished Drafts (404), & Bad Method (405)
  // =========================================================================
  {
    const invalidIds = [
      '',
      '   ',
      '../etc/passwd',
      'foo/bar',
      'rel..traversal',
      'bad id with spaces',
      'rel;drop-table',
      'a'.repeat(129),
    ];

    for (const badId of invalidIds) {
      const res = await handleWorkerApiRequest(
        new Request(
          `https://zoya.voicehq.workers.dev/api/releases/download?id=${encodeURIComponent(badId)}`
        ),
        baseEnv,
        mockCtx,
        { firestore: adapter, nowMsFn: () => fakeNowMs }
      );
      assert.equal(res.status, 400, `Expected HTTP 400 for invalid release ID "${badId}"`);
      const json = (await res.json()) as any;
      assert.equal(json.success, false);
      assert.equal(json.code, 'INVALID_RELEASE_ID');
    }

    // Valid-format non-existent release ID -> HTTP 404 RELEASE_NOT_FOUND
    const notFoundIdRes = await handleWorkerApiRequest(
      new Request('https://zoya.voicehq.workers.dev/api/releases/download?id=rel_nonexistent_999'),
      baseEnv,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(notFoundIdRes.status, 404);
    assert.equal(((await notFoundIdRes.json()) as any).code, 'RELEASE_NOT_FOUND');

    // Unpublished draft release ID -> HTTP 404 RELEASE_NOT_FOUND
    const draftRes = await handleWorkerApiRequest(
      new Request('https://zoya.voicehq.workers.dev/api/releases/download?id=rel_unpublished_draft'),
      baseEnv,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(draftRes.status, 404);
    assert.equal(((await draftRes.json()) as any).code, 'RELEASE_NOT_FOUND');

    // Unsupported HTTP method POST -> HTTP 405
    const postRes = await handleWorkerApiRequest(
      new Request('https://zoya.voicehq.workers.dev/api/releases/download?id=rel_gh_v103', {
        method: 'POST',
      }),
      baseEnv,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(postRes.status, 405);

    console.log('  ✓ Test 5: Invalid release IDs (400), missing IDs (404), unpublished drafts (404), and POST rejection (405) verified.');
  }

  console.log('\n✅ All 5 Zoya Worker APK Download Pipeline Regression Tests PASSED!');
}

runTests().catch((err) => {
  console.error('\n❌ Zoya Worker APK Download Pipeline Regression Tests FAILED:', err);
  process.exit(1);
});
