import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { WorkerFirestoreAdapter } from '../server/worker/firestore/adapter';
import { handleWorkerApiRequest } from '../server/worker/router';
import {
  DEVICE_TRIAL_LEDGER_COLLECTION,
  TRIAL_LIMIT_MS,
  computeAndroidTrialClientAuthToken,
} from '../server/worker/trial/service';
import type { WorkerEnv, WorkerExecutionContext } from '../server/worker/types';

/**
 * Independent reference implementation of Android's 32-bit FNV-1a token
 * to cross-check `computeAndroidTrialClientAuthToken`.
 */
function referenceAndroidFnv1aToken(deviceId: string): string {
  const clean = deviceId.trim();
  const raw = `zoya_trial_auth_v1|${clean}|com.riyajul.zoya`;
  let h = 0x811c9dc5;
  for (let i = 0; i < raw.length; i++) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `zoya_client_v1_${(h >>> 0).toString(16).padStart(8, '0')}`;
}

interface StoredVersionedDoc {
  version: number;
  data: Record<string, any>;
}

/**
 * In-memory Firestore adapter supporting optimistic version checking and
 * automatic ABORTED conflict retries (mirroring `FirestoreRestClient.runTransaction`)
 * so concurrent `POST /api/trial/sync` calls genuinely contend and retry.
 */
function createConcurrentMockFirestoreAdapter(options?: {
  onTransactionReadDelayMs?: number;
  failTransactionsWith?: Error | null;
}): {
  adapter: WorkerFirestoreAdapter;
  collections: Map<string, Map<string, StoredVersionedDoc>>;
  stats: {
    txAttempts: number;
    txConflicts: number;
    writes: number;
  };
  setFailTransactionsWith: (err: Error | null) => void;
} {
  const collections = new Map<string, Map<string, StoredVersionedDoc>>();
  const stats = {
    txAttempts: 0,
    txConflicts: 0,
    writes: 0,
  };
  let failTransactionsWith: Error | null = options?.failTransactionsWith ?? null;

  const getCol = (name: string) => {
    let col = collections.get(name);
    if (!col) {
      col = new Map();
      collections.set(name, col);
    }
    return col;
  };

  const adapter: WorkerFirestoreAdapter = {
    kind: 'firestore-rest',
    configured: true,
    backendType: 'test-mock',
    projectId: 'zoya-updates',
    databaseId: '(default)',
    client: null as any,

    async getCollectionDocs(collectionName) {
      return Array.from(getCol(collectionName).entries()).map(([id, entry]) => ({
        id,
        data: structuredClone(entry.data),
      }));
    },
    async countCollectionDocs(collectionName) {
      return getCol(collectionName).size;
    },
    async getDocumentById(collectionName, docId) {
      const entry = getCol(collectionName).get(docId);
      return {
        exists: Boolean(entry),
        id: docId,
        data: entry ? structuredClone(entry.data) : undefined,
      };
    },
    async batchGetDocuments(refs) {
      return Promise.all(
        refs.map((r) => adapter.getDocumentById(r.collectionName, r.docId))
      );
    },
    async queryDocumentsEq(collectionName, field, value, maxResults = 1) {
      const out: Array<{ id: string; data: Record<string, any> }> = [];
      for (const [id, entry] of getCol(collectionName).entries()) {
        if (entry.data[field] === value) {
          out.push({ id, data: structuredClone(entry.data) });
          if (out.length >= maxResults) break;
        }
      }
      return out;
    },
    async setDocumentById(collectionName, docId, data, writeOptions) {
      stats.writes += 1;
      const col = getCol(collectionName);
      const prev = col.get(docId);
      const nextData = writeOptions?.merge && prev
        ? { ...structuredClone(prev.data), ...structuredClone(data) }
        : structuredClone(data);
      col.set(docId, { version: (prev?.version ?? 0) + 1, data: nextData });
    },
    async deleteDocumentById(collectionName, docId) {
      getCol(collectionName).delete(docId);
    },
    async runTransaction(fn) {
      if (failTransactionsWith) {
        throw failTransactionsWith;
      }

      const maxAttempts = 5;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        stats.txAttempts += 1;
        const readVersions = new Map<string, number>();
        const stagedWrites: Array<{
          collectionName: string;
          docId: string;
          data: Record<string, any>;
          merge?: boolean;
        }> = [];

        const result = await fn({
          async get(collectionName, docId) {
            const entry = getCol(collectionName).get(docId);
            readVersions.set(`${collectionName}/${docId}`, entry?.version ?? 0);
            if (options?.onTransactionReadDelayMs) {
              await new Promise((r) => setTimeout(r, options.onTransactionReadDelayMs));
            }
            return {
              exists: Boolean(entry),
              id: docId,
              data: entry ? structuredClone(entry.data) : undefined,
            };
          },
          set(collectionName, docId, data, writeOptions) {
            stagedWrites.push({
              collectionName,
              docId,
              data: structuredClone(data),
              merge: writeOptions?.merge,
            });
          },
          delete() {
            // unused in trial tests
          },
        });

        // Optimistic concurrency check across all read documents
        let conflicted = false;
        for (const [key, expectedVersion] of readVersions.entries()) {
          const slashIdx = key.indexOf('/');
          const colName = key.slice(0, slashIdx);
          const docId = key.slice(slashIdx + 1);
          const currentVersion = getCol(colName).get(docId)?.version ?? 0;
          if (currentVersion !== expectedVersion) {
            conflicted = true;
            break;
          }
        }

        if (conflicted) {
          stats.txConflicts += 1;
          if (attempt < maxAttempts) {
            await new Promise((r) => setTimeout(r, 5));
            continue;
          }
          throw new Error('ABORTED: Transaction conflict retry limit exhausted.');
        }

        for (const write of stagedWrites) {
          stats.writes += 1;
          const col = getCol(write.collectionName);
          const prev = col.get(write.docId);
          const nextData = write.merge && prev
            ? { ...structuredClone(prev.data), ...write.data }
            : write.data;
          col.set(write.docId, {
            version: (prev?.version ?? 0) + 1,
            data: nextData,
          });
        }

        return result;
      }

      throw new Error('Transaction failed unexpectedly.');
    },
  };

  return {
    adapter,
    collections,
    stats,
    setFailTransactionsWith(err: Error | null) {
      failTransactionsWith = err;
    },
  };
}

function assertTrialCorsHeaders(res: Response): void {
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  const methods = res.headers.get('access-control-allow-methods') || '';
  assert.ok(methods.includes('POST'), `Expected POST in Allow-Methods, got: ${methods}`);
  assert.ok(methods.includes('OPTIONS'), `Expected OPTIONS in Allow-Methods, got: ${methods}`);
  const allowedHeaders = res.headers.get('access-control-allow-headers') || '';
  assert.ok(allowedHeaders.includes('Content-Type'), 'Missing Content-Type in Allow-Headers');
  assert.ok(allowedHeaders.includes('Accept'), 'Missing Accept in Allow-Headers');
  assert.ok(
    allowedHeaders.includes('X-Zoya-Client-Auth'),
    'Missing X-Zoya-Client-Auth in Allow-Headers'
  );
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
}

async function runTests(): Promise<void> {
  console.log('Running Cloudflare Worker POST /api/trial/sync Regression Tests...\n');

  const testHmacSecret = 'zoya_test_only_trial_hmac_secret_not_for_production_0123456789';
  const baseEnv: WorkerEnv = {
    ZOYA_ENVIRONMENT: 'production',
    PUBLIC_SITE_URL: 'https://zoya.voicehq.workers.dev',
    TRIAL_DEVICE_HMAC_SECRET: testHmacSecret,
  };
  const mockCtx: WorkerExecutionContext = {
    waitUntil() {
      // no-op
    },
  };

  const endpoint = 'https://zoya.voicehq.workers.dev/api/trial/sync';

  // ---------------------------------------------------------------------------
  // TEST 1: OPTIONS preflight, unsupported methods (405), and admin/auth CORS intact
  // ---------------------------------------------------------------------------
  {
    const { adapter } = createConcurrentMockFirestoreAdapter();

    const optRes = await handleWorkerApiRequest(
      new Request(endpoint, { method: 'OPTIONS' }),
      baseEnv,
      mockCtx,
      { firestore: adapter }
    );
    assert.equal(optRes.status, 204);
    assertTrialCorsHeaders(optRes);

    for (const unsupported of ['GET', 'PUT', 'PATCH', 'DELETE']) {
      const badMethodRes = await handleWorkerApiRequest(
        new Request(endpoint, { method: unsupported }),
        baseEnv,
        mockCtx,
        { firestore: adapter }
      );
      assert.equal(badMethodRes.status, 405, `Expected 405 for ${unsupported}`);
      assertTrialCorsHeaders(badMethodRes);
      const body = (await badMethodRes.json()) as any;
      assert.equal(body.success, false);
      assert.equal(body.code, 'METHOD_NOT_ALLOWED');
    }

    // Ensure admin and auth CORS policies were NOT weakened to wildcard '*'
    const authOptRes = await handleWorkerApiRequest(
      new Request('https://zoya.voicehq.workers.dev/api/auth/session', {
        method: 'OPTIONS',
        headers: { Origin: 'https://evil.example' },
      }),
      baseEnv,
      mockCtx,
      { firestore: adapter }
    );
    assert.equal(authOptRes.headers.get('access-control-allow-origin'), null);

    const adminOptRes = await handleWorkerApiRequest(
      new Request('https://zoya.voicehq.workers.dev/api/admin/releases', {
        method: 'OPTIONS',
        headers: { Origin: 'https://evil.example' },
      }),
      baseEnv,
      mockCtx,
      { firestore: adapter }
    );
    assert.equal(adminOptRes.headers.get('access-control-allow-origin'), null);

    console.log('  ✓ Test 1: OPTIONS preflight, 405 unsupported methods, and strict admin/auth CORS verified.');
  }

  // ---------------------------------------------------------------------------
  // TEST 2: Malformed JSON & invalid deviceId validation (400)
  // ---------------------------------------------------------------------------
  {
    const { adapter } = createConcurrentMockFirestoreAdapter();

    const malformedBodies = ['', '   ', '{bad json', '[]', '"just-a-string"', '123', 'null'];
    for (const rawBody of malformedBodies) {
      const res = await handleWorkerApiRequest(
        new Request(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: rawBody,
        }),
        baseEnv,
        mockCtx,
        { firestore: adapter }
      );
      assert.equal(res.status, 400, `Expected 400 for malformed body: ${rawBody}`);
      assertTrialCorsHeaders(res);
      const json = (await res.json()) as any;
      assert.equal(json.success, false);
      assert.equal(json.code, 'INVALID_JSON');
    }

    const invalidDeviceIds: unknown[] = [
      undefined,
      null,
      12345678,
      '',
      '   ',
      'short77', // 7 chars (< 8)
      'a'.repeat(161), // 161 chars (> 160)
      'unknown',
      'UNKNOWN',
      'null',
      'Null',
      'undefined',
      'UNDEFINED',
      'anonymous',
      'AnOnYmOuS',
      '  anonymous  ',
      'device id with space',
      'device/slash/1234',
      'device$illegal123',
    ];

    for (const badId of invalidDeviceIds) {
      const res = await handleWorkerApiRequest(
        new Request(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            deviceId: badId,
            reportedUsedMs: 0,
            deltaMs: 1000,
          }),
        }),
        baseEnv,
        mockCtx,
        { firestore: adapter }
      );
      assert.equal(res.status, 400, `Expected 400 for invalid deviceId: ${String(badId)}`);
      assertTrialCorsHeaders(res);
      const json = (await res.json()) as any;
      assert.equal(json.success, false);
      assert.equal(json.code, 'INVALID_DEVICE_ID');
    }

    console.log('  ✓ Test 2: Malformed JSON and invalid deviceId inputs return 400 with CORS headers.');
  }

  // ---------------------------------------------------------------------------
  // TEST 3: Missing / incorrect X-Zoya-Client-Auth header (401)
  // ---------------------------------------------------------------------------
  {
    const { adapter } = createConcurrentMockFirestoreAdapter();
    const deviceId = 'Pixel9Pro_AbCdEf12:34-56.78';
    const validToken = referenceAndroidFnv1aToken(deviceId);
    assert.equal(computeAndroidTrialClientAuthToken(deviceId), validToken);

    // Case sensitivity check: changing case of deviceId must change FNV token
    assert.notEqual(
      computeAndroidTrialClientAuthToken(deviceId.toLowerCase()),
      validToken,
      'FNV token must preserve deviceId case'
    );

    const invalidHeaders: Array<string | null> = [
      null,
      '',
      'zoya_client_v1_00000000',
      validToken.toUpperCase(), // exact case-sensitive match required
      `${validToken}x`,
      referenceAndroidFnv1aToken(deviceId.toLowerCase()),
      referenceAndroidFnv1aToken('OtherDevice_9999'),
    ];

    for (const hdr of invalidHeaders) {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      };
      if (hdr !== null) {
        headers['X-Zoya-Client-Auth'] = hdr;
      }

      const res = await handleWorkerApiRequest(
        new Request(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            deviceId,
            reportedUsedMs: 1000,
            deltaMs: 500,
          }),
        }),
        baseEnv,
        mockCtx,
        { firestore: adapter }
      );
      assert.equal(res.status, 401, `Expected 401 for auth header: ${String(hdr)}`);
      assertTrialCorsHeaders(res);
      const json = (await res.json()) as any;
      assert.equal(json.success, false);
      assert.equal(json.code, 'INVALID_CLIENT_AUTH');
    }

    console.log('  ✓ Test 3: Missing and invalid X-Zoya-Client-Auth headers return 401 with CORS headers.');
  }

  // ---------------------------------------------------------------------------
  // TEST 4: Missing TRIAL_DEVICE_HMAC_SECRET fails closed with HTTP 503
  // ---------------------------------------------------------------------------
  {
    const { adapter, collections } = createConcurrentMockFirestoreAdapter();
    const deviceId = 'OnePlus12_SecretCheck01';
    const token = referenceAndroidFnv1aToken(deviceId);

    const missingSecretEnvs: WorkerEnv[] = [
      { ZOYA_ENVIRONMENT: 'production' },
      { ZOYA_ENVIRONMENT: 'production', TRIAL_DEVICE_HMAC_SECRET: '' },
      { ZOYA_ENVIRONMENT: 'production', TRIAL_DEVICE_HMAC_SECRET: '   ' },
      { ZOYA_ENVIRONMENT: 'production', TRIAL_DEVICE_HMAC_SECRET: 'CHANGE_ME_SECRET' },
    ];

    for (const env of missingSecretEnvs) {
      const res = await handleWorkerApiRequest(
        new Request(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'X-Zoya-Client-Auth': token,
          },
          body: JSON.stringify({
            deviceId,
            reportedUsedMs: 1000,
            deltaMs: 500,
          }),
        }),
        env,
        mockCtx,
        { firestore: adapter }
      );
      assert.equal(res.status, 503);
      assertTrialCorsHeaders(res);
      const json = (await res.json()) as any;
      assert.equal(json.success, false);
      assert.equal(json.code, 'TRIAL_SECRET_NOT_CONFIGURED');
    }

    assert.equal(collections.size, 0, 'No Firestore documents should be created when secret is missing');
    console.log('  ✓ Test 4: Missing/placeholder TRIAL_DEVICE_HMAC_SECRET fails closed with HTTP 503.');
  }

  // ---------------------------------------------------------------------------
  // TEST 5: New record, existing record calculations, clamping, action ignored, cap at 600000 ms
  // ---------------------------------------------------------------------------
  {
    const { adapter, collections } = createConcurrentMockFirestoreAdapter();
    const rawDeviceId = '  Samsung_S24Ultra:Unit-01.A  ';
    const cleanDeviceId = rawDeviceId.trim();
    const token = referenceAndroidFnv1aToken(cleanDeviceId);
    const expectedFullHmac = crypto
      .createHmac('sha256', testHmacSecret)
      .update(cleanDeviceId, 'utf8')
      .digest('hex');

    let nowMs = 1798000001000;

    // 5a. New record: used = max(deltaMs=15000, reportedUsedMs=40000) = 40000
    const res1 = await handleWorkerApiRequest(
      new Request(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-Zoya-Client-Auth': token,
        },
        body: JSON.stringify({
          deviceId: rawDeviceId,
          reportedUsedMs: 40_000,
          deltaMs: 15_000,
          action: 'sync',
        }),
      }),
      baseEnv,
      mockCtx,
      { firestore: adapter, nowMsFn: () => nowMs }
    );
    assert.equal(res1.status, 200);
    assertTrialCorsHeaders(res1);
    const json1 = (await res1.json()) as any;
    assert.deepEqual(json1, {
      success: true,
      trialVerified: true,
      durableStorage: true,
      deviceIdHash: expectedFullHmac.slice(0, 16),
      usedFreeMs: 40_000,
      remainingFreeMs: 560_000,
      limitReached: false,
      serverTimestampMs: nowMs,
    });

    const ledgerCol = collections.get(DEVICE_TRIAL_LEDGER_COLLECTION);
    assert.ok(ledgerCol, 'Expected device_trial_ledger collection to be created');
    const stored1 = ledgerCol.get(expectedFullHmac)?.data;
    assert.ok(stored1, 'Expected document keyed by full HMAC-SHA256 hex');
    assert.deepEqual(stored1, {
      device_id_hash: expectedFullHmac,
      used_free_ms: 40_000,
      trial_limit_ms: TRIAL_LIMIT_MS,
      limit_reached: false,
      first_seen_at_ms: 1798000001000,
      updated_at_ms: 1798000001000,
      request_count: 1,
    });

    // 5b. Existing record: delta drives increase -> max(40000, 40000 + 25000, 50000) = 65000
    nowMs = 1798000060000;
    const res2 = await handleWorkerApiRequest(
      new Request(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-Zoya-Client-Auth': token,
        },
        body: JSON.stringify({
          deviceId: cleanDeviceId,
          reportedUsedMs: 50_000,
          deltaMs: 25_000,
          action: 'consume',
        }),
      }),
      baseEnv,
      mockCtx,
      { firestore: adapter, nowMsFn: () => nowMs }
    );
    assert.equal(res2.status, 200);
    const json2 = (await res2.json()) as any;
    assert.equal(json2.usedFreeMs, 65_000);
    assert.equal(json2.remainingFreeMs, 535_000);
    assert.equal(json2.limitReached, false);
    assert.equal(json2.serverTimestampMs, nowMs);

    const stored2 = ledgerCol.get(expectedFullHmac)?.data;
    assert.equal(stored2?.first_seen_at_ms, 1798000001000, 'first_seen_at_ms must be preserved');
    assert.equal(stored2?.updated_at_ms, 1798000060000);
    assert.equal(stored2?.request_count, 2);

    // 5c. Existing record: reportedUsedMs jumps ahead -> max(65000, 65000 + 0, 120000) = 120000
    // Negative deltaMs (-5000) is clamped to 0.
    nowMs = 1798000120000;
    const res3 = await handleWorkerApiRequest(
      new Request(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-Zoya-Client-Auth': token,
        },
        body: JSON.stringify({
          deviceId: cleanDeviceId,
          reportedUsedMs: 120_000,
          deltaMs: -5_000,
          action: 'check',
        }),
      }),
      baseEnv,
      mockCtx,
      { firestore: adapter, nowMsFn: () => nowMs }
    );
    assert.equal(res3.status, 200);
    const json3 = (await res3.json()) as any;
    assert.equal(json3.usedFreeMs, 120_000);
    assert.equal(json3.remainingFreeMs, 480_000);
    assert.equal(json3.limitReached, false);

    // 5d. Existing record: stale smaller reportedUsedMs + 0 delta never regresses usage
    nowMs = 1798000180000;
    const res4 = await handleWorkerApiRequest(
      new Request(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-Zoya-Client-Auth': token,
        },
        body: JSON.stringify({
          deviceId: cleanDeviceId,
          reportedUsedMs: 10_000,
          deltaMs: 0,
        }),
      }),
      baseEnv,
      mockCtx,
      { firestore: adapter, nowMsFn: () => nowMs }
    );
    assert.equal(res4.status, 200);
    const json4 = (await res4.json()) as any;
    assert.equal(json4.usedFreeMs, 120_000);
    assert.equal(json4.remainingFreeMs, 480_000);
    assert.equal(json4.limitReached, false);

    // 5e. Usage cap at 600000 ms (both sum overflow and oversized reportedUsedMs clamped to 600000)
    nowMs = 1798000240000;
    const res5 = await handleWorkerApiRequest(
      new Request(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-Zoya-Client-Auth': token,
        },
        body: JSON.stringify({
          deviceId: cleanDeviceId,
          reportedUsedMs: 9_999_999,
          deltaMs: 550_000,
        }),
      }),
      baseEnv,
      mockCtx,
      { firestore: adapter, nowMsFn: () => nowMs }
    );
    assert.equal(res5.status, 200);
    const json5 = (await res5.json()) as any;
    assert.equal(json5.usedFreeMs, 600_000);
    assert.equal(json5.remainingFreeMs, 0);
    assert.equal(json5.limitReached, true);

    const stored5 = ledgerCol.get(expectedFullHmac)?.data;
    assert.equal(stored5?.used_free_ms, 600_000);
    assert.equal(stored5?.limit_reached, true);
    assert.equal(stored5?.request_count, 5);

    // 5f. New record where deltaMs > reportedUsedMs
    const device2 = 'Xiaomi14_NewRecord_DeltaWins';
    const token2 = referenceAndroidFnv1aToken(device2);
    const resNewDelta = await handleWorkerApiRequest(
      new Request(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-Zoya-Client-Auth': token2,
        },
        body: JSON.stringify({
          deviceId: device2,
          reportedUsedMs: 5_000,
          deltaMs: 30_000,
        }),
      }),
      baseEnv,
      mockCtx,
      { firestore: adapter, nowMsFn: () => nowMs }
    );
    assert.equal(resNewDelta.status, 200);
    const jsonNewDelta = (await resNewDelta.json()) as any;
    assert.equal(jsonNewDelta.usedFreeMs, 30_000);
    assert.equal(jsonNewDelta.remainingFreeMs, 570_000);
    assert.equal(jsonNewDelta.limitReached, false);

    console.log(
      '  ✓ Test 5: New/existing ledger calculations, clamping, action ignore, and 600000 ms cap verified.'
    );
  }

  // ---------------------------------------------------------------------------
  // TEST 6: Concurrent transaction behavior (optimistic conflict + retry, no lost delta)
  // ---------------------------------------------------------------------------
  {
    const { adapter, collections, stats } = createConcurrentMockFirestoreAdapter({
      onTransactionReadDelayMs: 25,
    });
    const deviceId = 'NothingPhone2_ConcurrentTx01';
    const token = referenceAndroidFnv1aToken(deviceId);
    const expectedFullHmac = crypto
      .createHmac('sha256', testHmacSecret)
      .update(deviceId, 'utf8')
      .digest('hex');

    // Fire 3 concurrent POST /api/trial/sync requests with deltas 20s, 35s, 45s
    const deltas = [20_000, 35_000, 45_000];
    const responses = await Promise.all(
      deltas.map((deltaMs, idx) =>
        handleWorkerApiRequest(
          new Request(endpoint, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json',
              'X-Zoya-Client-Auth': token,
            },
            body: JSON.stringify({
              deviceId,
              reportedUsedMs: 0,
              deltaMs,
            }),
          }),
          baseEnv,
          mockCtx,
          { firestore: adapter, nowMsFn: () => 1798000500000 + idx * 100 }
        )
      )
    );

    for (const res of responses) {
      assert.equal(res.status, 200);
      assertTrialCorsHeaders(res);
    }

    assert.ok(
      stats.txConflicts >= 1,
      `Expected at least 1 concurrent transaction conflict/retry, observed ${stats.txConflicts}`
    );

    const finalDoc = collections.get(DEVICE_TRIAL_LEDGER_COLLECTION)?.get(expectedFullHmac)?.data;
    assert.ok(finalDoc, 'Expected ledger document after concurrent transactions');
    assert.equal(
      finalDoc.used_free_ms,
      20_000 + 35_000 + 45_000,
      'Concurrent transactions must preserve all deltas without lost updates'
    );
    assert.equal(finalDoc.request_count, 3);
    assert.equal(finalDoc.limit_reached, false);

    console.log(
      `  ✓ Test 6: Concurrent transactions resolved ${stats.txConflicts} conflicts with zero lost deltas (final used=${finalDoc.used_free_ms}ms, count=${finalDoc.request_count}).`
    );
  }

  // ---------------------------------------------------------------------------
  // TEST 7: Firestore unavailable / transaction error fails closed with HTTP 503
  // ---------------------------------------------------------------------------
  {
    const deviceId = 'MotorolaEdge_FailClosed01';
    const token = referenceAndroidFnv1aToken(deviceId);

    // 7a. Firestore adapter is null (unconfigured)
    const resNullDb = await handleWorkerApiRequest(
      new Request(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-Zoya-Client-Auth': token,
        },
        body: JSON.stringify({
          deviceId,
          reportedUsedMs: 1000,
          deltaMs: 1000,
        }),
      }),
      baseEnv,
      mockCtx,
      { firestore: null }
    );
    assert.equal(resNullDb.status, 503);
    assertTrialCorsHeaders(resNullDb);
    const jsonNullDb = (await resNullDb.json()) as any;
    assert.equal(jsonNullDb.success, false);
    assert.equal(jsonNullDb.code, 'STORAGE_UNAVAILABLE');

    // 7b. Firestore transaction throws network/service error
    const { adapter } = createConcurrentMockFirestoreAdapter({
      failTransactionsWith: new Error('Firestore 503 UNAVAILABLE'),
    });
    const resDbError = await handleWorkerApiRequest(
      new Request(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-Zoya-Client-Auth': token,
        },
        body: JSON.stringify({
          deviceId,
          reportedUsedMs: 1000,
          deltaMs: 1000,
        }),
      }),
      baseEnv,
      mockCtx,
      { firestore: adapter }
    );
    assert.equal(resDbError.status, 503);
    assertTrialCorsHeaders(resDbError);
    const jsonDbError = (await resDbError.json()) as any;
    assert.equal(jsonDbError.success, false);
    assert.equal(jsonDbError.code, 'STORAGE_UNAVAILABLE');

    console.log('  ✓ Test 7: Missing Firestore adapter and transaction failures fail closed with HTTP 503.');
  }

  console.log('\nALL WORKER TRIAL SYNC REGRESSION TESTS PASSED!');
}

runTests().catch((err) => {
  console.error('\nWORKER TRIAL SYNC TEST FAILED:', err);
  process.exit(1);
});
