import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  encodeFirestoreValue,
  decodeFirestoreValue,
  encodeDocumentFields,
  decodeDocumentFields,
  createFirestoreTimestamp,
  createFirestoreDouble,
  escapeFieldPath,
  escapeFieldSegment,
  collectMergeMaskFieldPaths,
  decodeBytesBase64,
} from '../server/worker/firestore/values';
import {
  TARGET_FIREBASE_PROJECT_ID,
  STAGING_FIREBASE_PROJECT_ID,
  TARGET_FIRESTORE_DATABASE_ID,
  resolveWorkerServiceAccountCredentials,
  createServiceAccountJwtAssertion,
  GoogleOAuthTokenProvider,
  getSharedGoogleOAuthTokenProvider,
  clearIsolateOAuthTokenCache,
} from '../server/worker/firestore/auth';
import {
  FirestoreRestClient,
  FirestoreRestError,
} from '../server/worker/firestore/client';
import {
  createWorkerFirestoreAdapterFromEnv,
  extractWorkerBinaryBytes,
} from '../server/worker/firestore/adapter';

function jsonRes(body: unknown, status = 200): Response {
  return new Response(body === undefined ? '' : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function generateEphemeralServiceAccountPem(): Promise<{
  privateKeyPem: string;
  publicKey: crypto.KeyObject;
}> {
  const pair = await globalThis.crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify']
  );

  const pkcs8 = Buffer.from(await globalThis.crypto.subtle.exportKey('pkcs8', pair.privateKey));
  const spki = Buffer.from(await globalThis.crypto.subtle.exportKey('spki', pair.publicKey));
  const b64 = pkcs8.toString('base64');
  const lines = b64.match(/.{1,64}/g)?.join('\n') || b64;
  const privateKeyPem = `-----BEGIN PRIVATE KEY-----\n${lines}\n-----END PRIVATE KEY-----`;
  const spkiB64 = spki.toString('base64');
  const spkiLines = spkiB64.match(/.{1,64}/g)?.join('\n') || spkiB64;
  const publicKeyPem = `-----BEGIN PUBLIC KEY-----\n${spkiLines}\n-----END PUBLIC KEY-----`;

  return {
    privateKeyPem,
    publicKey: crypto.createPublicKey(publicKeyPem),
  };
}

async function runTests(): Promise<void> {
  console.log('Running Cloudflare Firestore REST Adapter Test Suite (Mocked Transport)...');

  const { privateKeyPem, publicKey } = await generateEphemeralServiceAccountPem();
  const sampleClientEmail = 'mock-worker@zoya-updates.iam.gserviceaccount.com';

  // -----------------------------------------------------------------------
  // TEST 1: Typed value serialization & deserialization (all Firestore types)
  // -----------------------------------------------------------------------
  console.log('Test 1: Firestore REST value codec (string, integer, double, boolean, null, map, array, timestamp, bytes)...');
  {
    const chunk512Kb = new Uint8Array(524288);
    for (let i = 0; i < chunk512Kb.length; i++) {
      chunk512Kb[i] = (i * 31) & 0xff;
    }
    const tsDate = new Date('2026-12-11T10:15:30.123Z');

    const inputDoc = {
      id: 'release_1_0_3',
      versionCode: 4,
      zeroInt: 0,
      negInt: -17,
      ratio: 3.14159,
      isPublished: true,
      revoked: false,
      optionalReason: null,
      ignoredUndefined: undefined,
      tags: ['stable', 'voice', 26, null],
      emptyTags: [],
      linkedDevice: {
        deviceId: 'dev_abc_123',
        bindingVersion: 2,
        emptyMeta: {},
      },
      createdAtTs: tsDate,
      explicitTs: createFirestoreTimestamp('2026-12-11T10:16:00.000Z'),
      binaryData: chunk512Kb,
      emptyBytes: new Uint8Array(0),
    };

    const encodedFields = encodeDocumentFields(inputDoc);

    // Verify exact Firestore REST wire representations
    assert.deepEqual(encodedFields.id, { stringValue: 'release_1_0_3' });
    assert.deepEqual(encodedFields.versionCode, { integerValue: '4' });
    assert.deepEqual(encodedFields.zeroInt, { integerValue: '0' });
    assert.deepEqual(encodedFields.negInt, { integerValue: '-17' });
    assert.deepEqual(encodedFields.ratio, { doubleValue: 3.14159 });
    assert.deepEqual(encodedFields.isPublished, { booleanValue: true });
    assert.deepEqual(encodedFields.revoked, { booleanValue: false });
    assert.deepEqual(encodedFields.optionalReason, { nullValue: null });
    assert.equal('ignoredUndefined' in encodedFields, false);
    assert.deepEqual(encodedFields.emptyTags, { arrayValue: {} });
    assert.deepEqual(encodedFields.createdAtTs, { timestampValue: '2026-12-11T10:15:30.123Z' });
    assert.deepEqual(encodedFields.explicitTs, { timestampValue: '2026-12-11T10:16:00.000Z' });
    assert.equal('bytesValue' in encodedFields.binaryData, true);

    const decoded = decodeDocumentFields(encodedFields);
    assert.equal(decoded.id, 'release_1_0_3');
    assert.equal(decoded.versionCode, 4);
    assert.equal(typeof decoded.versionCode, 'number');
    assert.equal(decoded.zeroInt, 0);
    assert.equal(decoded.negInt, -17);
    assert.equal(decoded.ratio, 3.14159);
    assert.equal(decoded.isPublished, true);
    assert.equal(decoded.revoked, false);
    assert.equal(decoded.optionalReason, null);
    assert.deepEqual(decoded.tags, ['stable', 'voice', 26, null]);
    assert.deepEqual(decoded.emptyTags, []);
    assert.deepEqual(decoded.linkedDevice, {
      deviceId: 'dev_abc_123',
      bindingVersion: 2,
      emptyMeta: {},
    });
    assert.equal(decoded.createdAtTs, '2026-12-11T10:15:30.123Z');
    assert.equal(decoded.explicitTs, '2026-12-11T10:16:00.000Z');
    assert.ok(decoded.binaryData instanceof Uint8Array);
    assert.equal(decoded.binaryData.byteLength, 524288);
    assert.equal(
      crypto.createHash('sha256').update(decoded.binaryData).digest('hex'),
      crypto.createHash('sha256').update(chunk512Kb).digest('hex')
    );
    assert.ok(decoded.emptyBytes instanceof Uint8Array);
    assert.equal(decoded.emptyBytes.byteLength, 0);

    // Date decoding option & missing-fields edge cases
    assert.deepEqual(decodeFirestoreValue({ mapValue: {} }), {});
    assert.deepEqual(decodeFirestoreValue({ arrayValue: {} }), []);
    const asDate = decodeFirestoreValue(
      { timestampValue: '2026-12-11T10:15:30.123Z' },
      { decodeTimestampAsDate: true }
    );
    assert.ok(asDate instanceof Date);
    assert.equal((asDate as Date).toISOString(), '2026-12-11T10:15:30.123Z');

    // Reject directly nested arrays per Firestore spec
    assert.throws(() => encodeFirestoreValue([['nested']]), /nested arrays/i);

    // Field path escaping
    assert.equal(escapeFieldPath('linkedDevice.fcmToken'), 'linkedDevice.fcmToken');
    assert.equal(escapeFieldPath('user-meta.custom key'), '`user-meta`.`custom key`');
    console.log('  ✓ Passed Firestore REST value serialization & deserialization checks.');
  }

  // -----------------------------------------------------------------------
  // TEST 2: Service account credential resolution & canonical zoya-updates routing
  // -----------------------------------------------------------------------
  console.log('Test 2: Credential resolution & canonical zoya-updates/(default) routing...');
  {
    assert.equal(resolveWorkerServiceAccountCredentials({}), null);
    assert.equal(
      createWorkerFirestoreAdapterFromEnv({
        FIREBASE_PROJECT_ID: 'zoya-updates',
        FIREBASE_CLIENT_EMAIL: sampleClientEmail,
        FIREBASE_PRIVATE_KEY: '',
      }),
      null
    );

    const saJson = JSON.stringify({
      project_id: 'distinguished-arena-4wr9b',
      client_email: sampleClientEmail,
      private_key: privateKeyPem,
    });
    const saBase64 = Buffer.from(saJson, 'utf-8').toString('base64');

    const resolvedRaw = resolveWorkerServiceAccountCredentials({
      FIREBASE_SERVICE_ACCOUNT_JSON: saJson,
      FIRESTORE_DATABASE_ID: 'ai-studio-something-else',
    });
    assert.ok(resolvedRaw);
    assert.equal(resolvedRaw.projectId, TARGET_FIREBASE_PROJECT_ID);
    assert.equal(resolvedRaw.databaseId, TARGET_FIRESTORE_DATABASE_ID);
    assert.equal(resolvedRaw.clientEmail, sampleClientEmail);

    const resolvedB64 = resolveWorkerServiceAccountCredentials({
      FIREBASE_SERVICE_ACCOUNT_JSON: `"${saBase64}"`,
    });
    assert.ok(resolvedB64);
    assert.equal(resolvedB64.projectId, TARGET_FIREBASE_PROJECT_ID);

    const resolvedIndividual = resolveWorkerServiceAccountCredentials({
      FIREBASE_PROJECT_ID: 'zoya-updates',
      FIREBASE_CLIENT_EMAIL: sampleClientEmail,
      FIREBASE_PRIVATE_KEY: privateKeyPem.replace(/\n/g, '\\n'),
    });
    assert.ok(resolvedIndividual);
    assert.equal(resolvedIndividual.projectId, TARGET_FIREBASE_PROJECT_ID);
    console.log('  ✓ Passed credential parsing and canonical routing checks.');
  }

  // -----------------------------------------------------------------------
  // TEST 3: Web Crypto RS256 Service Account JWT assertion & OAuth2 caching + 401 refresh
  // -----------------------------------------------------------------------
  console.log('Test 3: Web Crypto RS256 OAuth2 token exchange, caching & 401 retry...');
  {
    const creds = {
      projectId: TARGET_FIREBASE_PROJECT_ID,
      databaseId: TARGET_FIRESTORE_DATABASE_ID,
      clientEmail: sampleClientEmail,
      privateKey: privateKeyPem,
    };

    const jwt = await createServiceAccountJwtAssertion(creds, { nowSec: 1700000000 });
    const parts = jwt.split('.');
    assert.equal(parts.length, 3);
    const [hdr, pay, sig] = parts;
    const headerJson = JSON.parse(Buffer.from(hdr, 'base64url').toString('utf-8'));
    const payloadJson = JSON.parse(Buffer.from(pay, 'base64url').toString('utf-8'));
    assert.equal(headerJson.alg, 'RS256');
    assert.equal(payloadJson.iss, sampleClientEmail);
    assert.equal(payloadJson.aud, 'https://oauth2.googleapis.com/token');
    assert.equal(payloadJson.scope, 'https://www.googleapis.com/auth/datastore');
    assert.equal(payloadJson.exp - payloadJson.iat, 3600);

    const verifier = crypto.createVerify('RSA-SHA256');
    verifier.update(`${hdr}.${pay}`);
    verifier.end();
    assert.equal(verifier.verify(publicKey, Buffer.from(sig, 'base64url')), true);

    let oauthCalls = 0;
    let fakeNowMs = 1700000000 * 1000;
    const provider = new GoogleOAuthTokenProvider(creds, {
      nowMsFn: () => fakeNowMs,
      fetchFn: async (input, init) => {
        assert.equal(String(input), 'https://oauth2.googleapis.com/token');
        assert.equal(init?.method, 'POST');
        oauthCalls += 1;
        return jsonRes({ access_token: `tok_${oauthCalls}`, expires_in: 3600 });
      },
    });

    // Concurrent calls deduplicate to 1 network request
    const [t1, t2] = await Promise.all([provider.getAccessToken(), provider.getAccessToken()]);
    assert.equal(t1, 'tok_1');
    assert.equal(t2, 'tok_1');
    assert.equal(oauthCalls, 1);

    // Near expiration (<300s remaining) triggers refresh
    fakeNowMs += 3350 * 1000;
    const t3 = await provider.getAccessToken();
    assert.equal(t3, 'tok_2');
    assert.equal(oauthCalls, 2);
    console.log('  ✓ Passed Web Crypto RS256 signing & OAuth2 token caching checks.');
  }

  // -----------------------------------------------------------------------
  // TEST 4: get, batchGet (order preservation + chunking), listDocuments pagination,
  //         runQuery, runAggregationQuery count, commit & preconditions
  // -----------------------------------------------------------------------
  console.log('Test 4: get, batchGet, listDocuments, runQuery, aggregation count & commit...');
  {
    const creds = {
      projectId: TARGET_FIREBASE_PROJECT_ID,
      databaseId: TARGET_FIRESTORE_DATABASE_ID,
      clientEmail: sampleClientEmail,
      privateKey: privateKeyPem,
    };

    const requests: Array<{ url: string; method: string; body: any; auth: string | null }> = [];
    let authFailOnce = true;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method || 'GET';
      const body = init?.body && typeof init.body === 'string' && !url.includes('oauth2.googleapis.com')
        ? JSON.parse(init.body)
        : undefined;

      if (url === 'https://oauth2.googleapis.com/token') {
        return jsonRes({ access_token: authFailOnce ? 'stale_token' : 'fresh_token', expires_in: 3600 });
      }

      const authHeader = new Headers(init?.headers).get('Authorization');
      requests.push({ url, method, body, auth: authHeader });

      if (authFailOnce && authHeader === 'Bearer stale_token') {
        authFailOnce = false;
        return jsonRes({ error: { code: 401, status: 'UNAUTHENTICATED', message: 'Expired token' } }, 401);
      }

      // 1. getDocument (found & missing)
      if (method === 'GET' && url.endsWith('/documents/licenses/lic_1')) {
        return jsonRes({
          name: 'projects/zoya-updates/databases/(default)/documents/licenses/lic_1',
          fields: encodeDocumentFields({ id: 'lic_1', status: 'active', bindingVersion: 3 }),
          createTime: '2026-12-01T00:00:00Z',
          updateTime: '2026-12-10T00:00:00Z',
        });
      }
      if (method === 'GET' && url.endsWith('/documents/licenses/lic_missing')) {
        return jsonRes({ error: { code: 404, status: 'NOT_FOUND', message: 'Not found' } }, 404);
      }

      // 2. batchGet (intentionally out of order!)
      if (method === 'POST' && url.endsWith('/documents:batchGet')) {
        const docs: string[] = body.documents;
        if (docs.length === 3) {
          return jsonRes([
            {
              found: {
                name: 'projects/zoya-updates/databases/(default)/documents/apk_chunks/rel_chunk_2',
                fields: encodeDocumentFields({ index: 2, size: 10 }),
              },
              readTime: '2026-12-11T00:00:00Z',
            },
            {
              missing: 'projects/zoya-updates/databases/(default)/documents/apk_chunks/rel_chunk_1',
              readTime: '2026-12-11T00:00:00Z',
            },
            {
              found: {
                name: 'projects/zoya-updates/databases/(default)/documents/apk_chunks/rel_chunk_0',
                fields: encodeDocumentFields({ index: 0, size: 524288 }),
              },
              readTime: '2026-12-11T00:00:00Z',
            },
          ]);
        }
        // >100 batch test
        return jsonRes(
          docs.map((name, i) => ({
            found: {
              name,
              fields: encodeDocumentFields({ seq: i }),
            },
          }))
        );
      }

      // 3. listDocuments pagination (2 pages)
      if (method === 'GET' && url.includes('/documents/releases?')) {
        const parsed = new URL(url);
        const token = parsed.searchParams.get('pageToken');
        if (!token) {
          return jsonRes({
            documents: [
              {
                name: 'projects/zoya-updates/databases/(default)/documents/releases/rel_1',
                fields: encodeDocumentFields({ id: 'rel_1', versionCode: 1, isPublished: true }),
              },
            ],
            nextPageToken: 'page_2_cursor',
          });
        }
        return jsonRes({
          documents: [
            {
              name: 'projects/zoya-updates/databases/(default)/documents/releases/rel_2',
              fields: encodeDocumentFields({ id: 'rel_2', versionCode: 2, isPublished: false }),
            },
          ],
        });
      }

      // 4. runQuery (match & empty)
      if (method === 'POST' && url.endsWith('/documents:runQuery')) {
        const val = body?.structuredQuery?.where?.fieldFilter?.value?.stringValue;
        if (val === 'hash_missing') {
          return jsonRes([{ readTime: '2026-12-11T00:00:00Z' }]);
        }
        return jsonRes([
          {
            document: {
              name: 'projects/zoya-updates/databases/(default)/documents/licenses/lic_by_hash',
              fields: encodeDocumentFields({ id: 'lic_by_hash', keyHash: val }),
            },
            readTime: '2026-12-11T00:00:00Z',
          },
        ]);
      }

      // 5. runAggregationQuery (COUNT)
      if (method === 'POST' && url.endsWith('/documents:runAggregationQuery')) {
        return jsonRes([
          {
            result: {
              aggregateFields: {
                total_count: { integerValue: '42' },
              },
            },
            readTime: '2026-12-11T00:00:00Z',
          },
        ]);
      }

      // 6. commit
      if (method === 'POST' && url.endsWith('/documents:commit')) {
        return jsonRes({
          commitTime: '2026-12-11T05:00:00Z',
          writeResults: body.writes.map(() => ({ updateTime: '2026-12-11T05:00:00Z' })),
        });
      }

      throw new Error(`Unexpected mocked fetch call: ${method} ${url}`);
    };

    const adapter = createWorkerFirestoreAdapterFromEnv(
      {
        FIREBASE_PROJECT_ID: creds.projectId,
        FIREBASE_CLIENT_EMAIL: creds.clientEmail,
        FIREBASE_PRIVATE_KEY: creds.privateKey,
      },
      { fetchFn: mockFetch }
    );
    assert.ok(adapter);
    assert.equal(adapter.backendType, 'firestore-rest');
    assert.equal(adapter.projectId, 'zoya-updates');
    assert.equal(adapter.databaseId, '(default)');

    // getDocumentById (triggers 401 -> token refresh -> 200 retry!)
    const doc1 = await adapter.getDocumentById('licenses', 'lic_1');
    assert.equal(doc1.exists, true);
    assert.equal(doc1.id, 'lic_1');
    assert.equal(doc1.data?.bindingVersion, 3);

    const docMissing = await adapter.getDocumentById('licenses', 'lic_missing');
    assert.equal(docMissing.exists, false);
    assert.equal(docMissing.data, undefined);

    // batchGet preserves exact order
    const batchOut = await adapter.batchGetDocuments([
      { collectionName: 'apk_chunks', docId: 'rel_chunk_0' },
      { collectionName: 'apk_chunks', docId: 'rel_chunk_1' },
      { collectionName: 'apk_chunks', docId: 'rel_chunk_2' },
    ]);
    assert.deepEqual(
      batchOut.map((d) => ({ id: d.id, exists: d.exists, index: d.data?.index })),
      [
        { id: 'rel_chunk_0', exists: true, index: 0 },
        { id: 'rel_chunk_1', exists: false, index: undefined },
        { id: 'rel_chunk_2', exists: true, index: 2 },
      ]
    );

    // batchGet > 100 docs splits into 2 requests
    const manyRefs = Array.from({ length: 105 }, (_, i) => ({
      collectionName: 'apk_chunks',
      docId: `chunk_${i}`,
    }));
    const manyOut = await adapter.batchGetDocuments(manyRefs);
    assert.equal(manyOut.length, 105);
    assert.equal(manyOut[104].id, 'chunk_104');

    // listDocuments pagination
    const listed = await adapter.getCollectionDocs('releases');
    assert.equal(listed.length, 2);
    assert.deepEqual(
      listed.map((r) => r.id),
      ['rel_1', 'rel_2']
    );

    // runQuery (found + empty)
    const foundQuery = await adapter.queryDocumentsEq('licenses', 'keyHash', 'abc123', 1);
    assert.equal(foundQuery.length, 1);
    assert.equal(foundQuery[0].id, 'lic_by_hash');

    const emptyQuery = await adapter.queryDocumentsEq('licenses', 'keyHash', 'hash_missing', 1);
    assert.deepEqual(emptyQuery, []);

    // countCollectionDocs
    const count = await adapter.countCollectionDocs('fcm_devices');
    assert.equal(count, 42);

    // setDocumentById full vs merge vs delete with precondition
    requests.length = 0;
    await adapter.setDocumentById('releases', 'rel_1', { id: 'rel_1', versionCode: 1 });
    await adapter.setDocumentById(
      'releases',
      'rel_1',
      { notificationSentAt: '2026-12-11T05:00:00Z', updatedAt: '2026-12-11T05:00:00Z' },
      { merge: true, precondition: { exists: true } }
    );
    await adapter.deleteDocumentById('releases', 'rel_old', {
      precondition: { updateTime: '2026-12-01T00:00:00Z' },
    });

    assert.equal(requests.length, 3);
    // Full set has NO updateMask
    assert.equal(requests[0].body.writes[0].updateMask, undefined);
    // Merge set has updateMask + currentDocument
    assert.deepEqual(requests[1].body.writes[0].updateMask, {
      fieldPaths: ['notificationSentAt', 'updatedAt'],
    });
    assert.deepEqual(requests[1].body.writes[0].currentDocument, { exists: true });
    // Delete has delete path + currentDocument.updateTime
    assert.equal(
      requests[2].body.writes[0].delete,
      'projects/zoya-updates/databases/(default)/documents/releases/rel_old'
    );
    assert.deepEqual(requests[2].body.writes[0].currentDocument, {
      updateTime: '2026-12-01T00:00:00Z',
    });

    console.log('  ✓ Passed get, batchGet, listDocuments, runQuery, aggregation count, 401 refresh & commit checks.');
  }

  // -----------------------------------------------------------------------
  // TEST 5: Transaction ABORTED conflict retries, retryTransaction, rollback & error codes
  // -----------------------------------------------------------------------
  console.log('Test 5: Transaction ABORTED retries, retryTransaction chaining, rollback & error mapping...');
  {
    const creds = {
      projectId: TARGET_FIREBASE_PROJECT_ID,
      databaseId: TARGET_FIRESTORE_DATABASE_ID,
      clientEmail: sampleClientEmail,
      privateKey: privateKeyPem,
    };

    const beginCalls: any[] = [];
    const rollbackCalls: string[] = [];
    let commitAttempt = 0;
    let simulatePermanentAbort = false;

    const sleepDurations: number[] = [];
    const client = new FirestoreRestClient(creds, {
      maxTransactionRetries: 3,
      baseRetryDelayMs: 20,
      randomFn: () => 0,
      sleepFn: async (ms) => {
        sleepDurations.push(ms);
      },
      fetchFn: async (input, init) => {
        const url = String(input);
        const body = init?.body && typeof init.body === 'string' && !url.includes('oauth2.googleapis.com')
          ? JSON.parse(init.body)
          : undefined;

        if (url === 'https://oauth2.googleapis.com/token') {
          return jsonRes({ access_token: 'tx_token', expires_in: 3600 });
        }

        if (url.endsWith('/documents:beginTransaction')) {
          beginCalls.push(body);
          return jsonRes({ transaction: `tx_${beginCalls.length}` });
        }

        if (url.includes('/documents/licenses/lic_tx')) {
          return jsonRes({
            name: 'projects/zoya-updates/databases/(default)/documents/licenses/lic_tx',
            fields: encodeDocumentFields({
              id: 'lic_tx',
              status: 'unactivated',
              bindingVersion: 0,
            }),
          });
        }

        if (url.endsWith('/documents:commit')) {
          commitAttempt += 1;
          if (simulatePermanentAbort || commitAttempt < 3) {
            return jsonRes(
              {
                error: {
                  code: 409,
                  status: 'ABORTED',
                  message: 'Transaction lock timeout / contention conflict',
                },
              },
              409
            );
          }
          return jsonRes({
            commitTime: '2026-12-11T05:05:00Z',
            writeResults: [{ updateTime: '2026-12-11T05:05:00Z' }],
          });
        }

        if (url.endsWith('/documents:rollback')) {
          rollbackCalls.push(body.transaction);
          return jsonRes({});
        }

        if (url.endsWith('/documents/quota_test/doc_1')) {
          return jsonRes(
            {
              error: {
                code: 429,
                status: 'RESOURCE_EXHAUSTED',
                message: 'Quota exceeded for Firestore operations.',
              },
            },
            429
          );
        }

        throw new Error(`Unexpected mocked fetch call: ${url}`);
      },
    });

    // Succeeds on 3rd attempt after 2 ABORTED conflicts, chaining retryTransaction
    const txOut = await client.runTransaction(async (tx) => {
      const snap = await tx.get('licenses', 'lic_tx');
      assert.equal(snap.exists, true);
      const nextBinding = Number(snap.data?.bindingVersion || 0) + 1;
      tx.set('licenses', 'lic_tx', {
        ...snap.data,
        status: 'active',
        bindingVersion: nextBinding,
      });
      return { bindingVersion: nextBinding };
    });

    assert.equal(txOut.bindingVersion, 1);
    assert.equal(beginCalls.length, 3);
    assert.deepEqual(beginCalls[0], { options: { readWrite: {} } });
    assert.deepEqual(beginCalls[1], { options: { readWrite: { retryTransaction: 'tx_1' } } });
    assert.deepEqual(beginCalls[2], { options: { readWrite: { retryTransaction: 'tx_2' } } });
    assert.deepEqual(sleepDurations, [20, 40]);

    // Exhausting retries throws FirestoreRestError('aborted') and rolls back final tx
    simulatePermanentAbort = true;
    rollbackCalls.length = 0;
    await assert.rejects(
      () =>
        client.runTransaction(async (tx) => {
          await tx.get('licenses', 'lic_tx');
          tx.set('licenses', 'lic_tx', { status: 'active' });
        }),
      (err: unknown) => err instanceof FirestoreRestError && err.code === 'aborted' && err.status === 409
    );
    assert.equal(rollbackCalls.length, 1);

    // Application error inside callback rolls back immediately without retrying
    const prevBegins = beginCalls.length;
    rollbackCalls.length = 0;
    await assert.rejects(
      () =>
        client.runTransaction(async (tx) => {
          await tx.get('licenses', 'lic_tx');
          throw new Error('Domain validation rejected activation');
        }),
      /Domain validation rejected activation/
    );
    assert.equal(beginCalls.length, prevBegins + 1);
    assert.equal(rollbackCalls.length, 1);

    // Quota / 429 error maps to Firebase-compatible `resource-exhausted`
    await assert.rejects(
      () => client.getDocument('quota_test', 'doc_1'),
      (err: unknown) =>
        err instanceof FirestoreRestError &&
        err.code === 'resource-exhausted' &&
        err.status === 429
    );

    console.log('  ✓ Passed transaction ABORTED retry, rollback, and FirestoreRestError mapping checks.');
  }

  // -----------------------------------------------------------------------
  // TEST 6: Exact 64-bit integer precision & boundary safety
  // -----------------------------------------------------------------------
  console.log('Test 6: Exact 64-bit integer precision, bigint decoding, and unsafe number guards...');
  {
    const maxSafe = decodeFirestoreValue({ integerValue: String(Number.MAX_SAFE_INTEGER) });
    assert.equal(typeof maxSafe, 'number');
    assert.equal(maxSafe, 9007199254740991);

    const minSafe = decodeFirestoreValue({ integerValue: String(Number.MIN_SAFE_INTEGER) });
    assert.equal(typeof minSafe, 'number');
    assert.equal(minSafe, -9007199254740991);

    const unsafePos = decodeFirestoreValue({ integerValue: '9007199254740993' });
    assert.equal(typeof unsafePos, 'bigint');
    assert.equal(unsafePos, 9007199254740993n);

    const int64Max = decodeFirestoreValue({ integerValue: '9223372036854775807' });
    assert.equal(int64Max, 9223372036854775807n);

    const int64Min = decodeFirestoreValue({ integerValue: '-9223372036854775808' });
    assert.equal(int64Min, -9223372036854775808n);

    const asString = decodeFirestoreValue(
      { integerValue: '9223372036854775807' },
      { unsafeIntegerMode: 'string' }
    );
    assert.equal(typeof asString, 'string');
    assert.equal(asString, '9223372036854775807');

    // Round-trip bigint encoding
    assert.deepEqual(encodeFirestoreValue(9007199254740993n), {
      integerValue: '9007199254740993',
    });
    assert.deepEqual(encodeFirestoreValue(-9223372036854775808n), {
      integerValue: '-9223372036854775808',
    });

    // Reject bigint outside signed int64 bounds
    assert.throws(() => encodeFirestoreValue(9223372036854775808n), RangeError);
    assert.throws(() => encodeFirestoreValue(-9223372036854775809n), RangeError);

    // Reject unsafe JS integer numbers instead of silently turning them into doubleValue
    assert.throws(() => encodeFirestoreValue(9007199254740994), RangeError);
    assert.throws(() => encodeFirestoreValue(-9007199254740994), RangeError);

    // Explicit double wrapper works cleanly
    assert.deepEqual(encodeFirestoreValue(createFirestoreDouble(9007199254740994)), {
      doubleValue: 9007199254740994,
    });

    // Reject invalid integer strings on decode
    assert.throws(() => decodeFirestoreValue({ integerValue: '12.34' }), /Invalid Firestore integerValue/);
    assert.throws(() => decodeFirestoreValue({ integerValue: 'abc' }), /Invalid Firestore integerValue/);

    console.log('  ✓ Passed exact 64-bit integer precision and unsafe-integer rejection checks.');
  }

  // -----------------------------------------------------------------------
  // TEST 7: Resource name encoding — percent-encoded URL paths vs unencoded JSON bodies
  // -----------------------------------------------------------------------
  console.log('Test 7: Resource name encoding (URL paths vs JSON bodies), special chars & duplicate refs...');
  {
    const creds = {
      projectId: TARGET_FIREBASE_PROJECT_ID,
      databaseId: TARGET_FIRESTORE_DATABASE_ID,
      clientEmail: sampleClientEmail,
      privateKey: privateKeyPem,
    };

    const capturedGetUrls: string[] = [];
    let capturedBatchGetDocuments: string[] = [];
    let capturedCommitDocName = '';

    const client = new FirestoreRestClient(creds, {
      fetchFn: async (input, init) => {
        const url = String(input);
        if (url === 'https://oauth2.googleapis.com/token') {
          return jsonRes({ access_token: 'batch_tok', expires_in: 3600 });
        }
        const root = 'projects/zoya-updates/databases/(default)/documents/users';
        if (url.endsWith('/documents:batchGet')) {
          const body = JSON.parse(String(init?.body || '{}'));
          capturedBatchGetDocuments = body.documents;
          assert.equal(body.documents.length, 7);
          // Firestore REST v1 JSON responses return unencoded UTF-8 resource names
          return jsonRes([
            {
              found: {
                name: `${root}/%40literal`,
                fields: encodeDocumentFields({ kind: 'literal-percent-40' }),
              },
            },
            {
              missing: `${root}/missing+plus:colon`,
            },
            {
              found: {
                name: `${root}/alice@example.com`,
                fields: encodeDocumentFields({ kind: 'email' }),
              },
            },
            {
              found: {
                name: `${root}/hello world`,
                fields: encodeDocumentFields({ kind: 'space' }),
              },
            },
            {
              found: {
                name: `${root}/जोया`,
                fields: encodeDocumentFields({ kind: 'unicode' }),
              },
            },
            {
              found: {
                name: `${root}/plus+colon:id`,
                fields: encodeDocumentFields({ kind: 'plus-colon' }),
              },
            },
          ]);
        }
        if (url.endsWith('/documents:commit')) {
          const body = JSON.parse(String(init?.body || '{}'));
          capturedCommitDocName = body.writes[0].update.name;
          return jsonRes({ commitTime: '2026-12-11T06:00:00Z', writeResults: [{}] });
        }
        if (url.includes('/documents/users/')) {
          capturedGetUrls.push(url);
          if (url.endsWith('/documents/users/%2540literal')) {
            return jsonRes({
              name: `${root}/%40literal`,
              fields: encodeDocumentFields({ kind: 'literal-percent-40' }),
            });
          }
          if (url.endsWith('/documents/users/hello%20world')) {
            return jsonRes({
              name: `${root}/hello world`,
              fields: encodeDocumentFields({ kind: 'space' }),
            });
          }
          if (url.endsWith('/documents/users/%E0%A4%9C%E0%A5%8B%E0%A4%AF%E0%A4%BE')) {
            return jsonRes({
              name: `${root}/जोया`,
              fields: encodeDocumentFields({ kind: 'unicode' }),
            });
          }
        }
        throw new Error(`Unexpected mocked fetch call: ${url}`);
      },
    });

    const refs = [
      { collectionName: 'users', docId: 'alice@example.com' },
      { collectionName: 'users', docId: 'hello world' },
      { collectionName: 'users', docId: 'plus+colon:id' },
      { collectionName: 'users', docId: 'missing+plus:colon' },
      { collectionName: 'users', docId: 'जोया' },
      { collectionName: 'users', docId: '%40literal' },
      { collectionName: 'users', docId: 'alice@example.com' }, // duplicate ref
    ];

    const results = await client.batchGet(refs);
    const root = 'projects/zoya-updates/databases/(default)/documents/users';

    // Verify :batchGet JSON body sends UNENCODED UTF-8 resource names (never percent-encoded)
    assert.deepEqual(capturedBatchGetDocuments, [
      `${root}/alice@example.com`,
      `${root}/hello world`,
      `${root}/plus+colon:id`,
      `${root}/missing+plus:colon`,
      `${root}/जोया`,
      `${root}/%40literal`,
      `${root}/alice@example.com`,
    ]);

    assert.equal(results.length, 7);
    assert.deepEqual(
      results.map((r) => ({ id: r.id, exists: r.exists, kind: r.data?.kind })),
      [
        { id: 'alice@example.com', exists: true, kind: 'email' },
        { id: 'hello world', exists: true, kind: 'space' },
        { id: 'plus+colon:id', exists: true, kind: 'plus-colon' },
        { id: 'missing+plus:colon', exists: false, kind: undefined },
        { id: 'जोया', exists: true, kind: 'unicode' },
        { id: '%40literal', exists: true, kind: 'literal-percent-40' },
        { id: 'alice@example.com', exists: true, kind: 'email' },
      ]
    );

    // Verify :commit JSON body sends UNENCODED UTF-8 resource names (e.g. %40literal and spaces)
    await client.commit([
      {
        type: 'set',
        collectionName: 'users',
        docId: '%40literal',
        data: { label: 'verbatim' },
      },
    ]);
    assert.equal(capturedCommitDocName, `${root}/%40literal`);

    // Verify GET URL paths percent-encode special characters while decoded snap.id stays verbatim
    const litSnap = await client.getDocument('users', '%40literal');
    const spaceSnap = await client.getDocument('users', 'hello world');
    const uniSnap = await client.getDocument('users', 'जोया');
    assert.equal(litSnap.id, '%40literal');
    assert.equal(spaceSnap.id, 'hello world');
    assert.equal(uniSnap.id, 'जोया');
    assert.equal(capturedGetUrls[0].endsWith('/documents/users/%2540literal'), true);
    assert.equal(capturedGetUrls[1].endsWith('/documents/users/hello%20world'), true);
    assert.equal(
      capturedGetUrls[2].endsWith('/documents/users/%E0%A4%9C%E0%A5%8B%E0%A4%AF%E0%A4%BE'),
      true
    );

    console.log('  ✓ Passed URL path encoding vs unencoded JSON resource names & literal %XX checks.');
  }

  // -----------------------------------------------------------------------
  // TEST 8: Deep merge updateMask leaf paths & field-path escaping
  // -----------------------------------------------------------------------
  console.log('Test 8: Deep merge updateMask leaf paths & field-path escaping...');
  {
    const encoded = encodeDocumentFields({
      linkedDevice: {
        fcmToken: 'tok_abc',
        nested: {
          version: 2,
          'dotted.inner': true,
        },
      },
      emptyObj: {},
      'meta.dot': 'val',
      'user-agent': 'android',
    });

    const maskPaths = collectMergeMaskFieldPaths(encoded);
    assert.deepEqual(maskPaths, [
      'linkedDevice.fcmToken',
      'linkedDevice.nested.version',
      'linkedDevice.nested.`dotted.inner`',
      'emptyObj',
      '`meta.dot`',
      '`user-agent`',
    ]);

    assert.equal(escapeFieldSegment('meta.dot'), '`meta.dot`');
    assert.equal(escapeFieldSegment('a`b\\c'), '`a\\`b\\\\c`');
    assert.throws(() => escapeFieldPath(''), /empty/i);
    assert.throws(() => escapeFieldPath('a..b'), /empty segment/i);
    assert.throws(() => escapeFieldPath('.leading'), /empty segment/i);
    assert.throws(() => escapeFieldPath('trailing.'), /empty segment/i);

    const creds = {
      projectId: TARGET_FIREBASE_PROJECT_ID,
      databaseId: TARGET_FIRESTORE_DATABASE_ID,
      clientEmail: sampleClientEmail,
      privateKey: privateKeyPem,
    };

    let capturedCommitBody: any = null;
    let capturedQueryBody: any = null;
    const client = new FirestoreRestClient(creds, {
      fetchFn: async (input, init) => {
        const url = String(input);
        if (url === 'https://oauth2.googleapis.com/token') {
          return jsonRes({ access_token: 'mask_tok', expires_in: 3600 });
        }
        if (url.endsWith('/documents:commit')) {
          capturedCommitBody = JSON.parse(String(init?.body || '{}'));
          return jsonRes({ commitTime: '2026-12-11T06:00:00Z', writeResults: [{}] });
        }
        if (url.endsWith('/documents:runQuery')) {
          capturedQueryBody = JSON.parse(String(init?.body || '{}'));
          return jsonRes([{ readTime: '2026-12-11T06:00:00Z' }]);
        }
        throw new Error(`Unexpected mocked fetch call: ${url}`);
      },
    });

    await client.commit([
      {
        type: 'set',
        collectionName: 'licenses',
        docId: 'lic_mask',
        data: {
          linkedDevice: { fcmToken: 'new_fcm' },
          emptyObj: {},
          'meta.dot': 'y',
        },
        merge: true,
      },
    ]);
    assert.deepEqual(capturedCommitBody.writes[0].updateMask, {
      fieldPaths: ['linkedDevice.fcmToken', 'emptyObj', '`meta.dot`'],
    });

    await client.runQuery('licenses', {
      filters: [{ field: 'user-meta.custom key', op: 'EQUAL', value: 'v1' }],
      limit: 5,
    });
    assert.equal(
      capturedQueryBody.structuredQuery.where.fieldFilter.field.fieldPath,
      '`user-meta`.`custom key`'
    );
    console.log('  ✓ Passed deep merge updateMask & field-path escaping checks.');
  }

  // -----------------------------------------------------------------------
  // TEST 9: Transaction edge cases (tx.get & beginTransaction ABORTED retries,
  //         write coalescing, jittered backoff, read-before-write enforcement)
  // -----------------------------------------------------------------------
  console.log('Test 9: Transaction tx.get/beginTransaction retries, write coalescing & jittered backoff...');
  {
    const creds = {
      projectId: TARGET_FIREBASE_PROJECT_ID,
      databaseId: TARGET_FIRESTORE_DATABASE_ID,
      clientEmail: sampleClientEmail,
      privateKey: privateKeyPem,
    };

    let beginCount = 0;
    let getCount = 0;
    let committedWrites: any[] = [];
    const rollbackTxIds: string[] = [];
    const sleepDurations: number[] = [];

    const client = new FirestoreRestClient(creds, {
      maxTransactionRetries: 5,
      baseRetryDelayMs: 40,
      randomFn: () => 0.5, // jitter = 50% of 0.5 * expDelay
      sleepFn: async (ms) => {
        sleepDurations.push(ms);
      },
      fetchFn: async (input, init) => {
        const url = String(input);
        const body =
          init?.body && typeof init.body === 'string' && !url.includes('oauth2.googleapis.com')
            ? JSON.parse(init.body)
            : undefined;

        if (url === 'https://oauth2.googleapis.com/token') {
          return jsonRes({ access_token: 'tx_edge_tok', expires_in: 3600 });
        }

        if (url.endsWith('/documents:beginTransaction')) {
          beginCount += 1;
          if (beginCount === 1) {
            return jsonRes(
              { error: { code: 409, status: 'ABORTED', message: 'Busy during beginTransaction' } },
              409
            );
          }
          return jsonRes({ transaction: `tx_edge_${beginCount}` });
        }

        if (url.includes('/documents/licenses/lic_coalesce')) {
          getCount += 1;
          if (getCount === 1) {
            return jsonRes(
              { error: { code: 409, status: 'ABORTED', message: 'Read lock ABORTED on tx.get' } },
              409
            );
          }
          return jsonRes({
            name: 'projects/zoya-updates/databases/(default)/documents/licenses/lic_coalesce',
            fields: encodeDocumentFields({ id: 'lic_coalesce', status: 'active' }),
          });
        }

        if (url.endsWith('/documents:commit')) {
          committedWrites = body.writes;
          return jsonRes({
            commitTime: '2026-12-11T06:10:00Z',
            writeResults: body.writes.map(() => ({ updateTime: '2026-12-11T06:10:00Z' })),
          });
        }

        if (url.endsWith('/documents:rollback')) {
          rollbackTxIds.push(body.transaction);
          return jsonRes({});
        }

        throw new Error(`Unexpected mocked fetch call: ${url}`);
      },
    });

    // Attempt 1: beginTransaction ABORTED -> jittered backoff 40 + 0.5*20 = 50ms
    // Attempt 2: tx.get ABORTED -> retryTransaction: tx_edge_2, jittered backoff 80 + 0.5*40 = 100ms
    // Attempt 3: succeeds & coalesces repeated writes per document
    await client.runTransaction(async (tx) => {
      const snap = await tx.get('licenses', 'lic_coalesce');
      assert.equal(snap.exists, true);

      // Multiple writes to doc A should coalesce into 1 deep-merged set write
      tx.set(
        'licenses',
        'lic_coalesce',
        { status: 'active', linkedDevice: { model: 'Pixel', fcmToken: 'old' } },
        { merge: true }
      );
      tx.set(
        'licenses',
        'lic_coalesce',
        { linkedDevice: { fcmToken: 'new' }, lastVerifiedAt: '2026-12-11T06:10:00Z' },
        { merge: true }
      );

      // Write then delete doc B should coalesce into 1 delete write
      tx.set('sessions', 'sess_1', { active: true });
      tx.delete('sessions', 'sess_1', { precondition: { exists: true } });

      // Delete then set doc C should coalesce into 1 full overwrite set (merge: false)
      tx.delete('audit', 'entry_1');
      tx.set('audit', 'entry_1', { recreated: true }, { merge: true });
    });

    assert.equal(beginCount, 3);
    assert.equal(getCount, 2);
    assert.deepEqual(sleepDurations, [50, 100]);
    assert.equal(committedWrites.length, 3);

    // Doc A: single coalesced merge write
    const writeA = committedWrites[0];
    assert.deepEqual(decodeDocumentFields(writeA.update.fields), {
      status: 'active',
      linkedDevice: { model: 'Pixel', fcmToken: 'new' },
      lastVerifiedAt: '2026-12-11T06:10:00Z',
    });
    assert.deepEqual(writeA.updateMask.fieldPaths, [
      'status',
      'linkedDevice.model',
      'linkedDevice.fcmToken',
      'lastVerifiedAt',
    ]);

    // Doc B: single coalesced delete write with precondition
    assert.equal(
      committedWrites[1].delete,
      'projects/zoya-updates/databases/(default)/documents/sessions/sess_1'
    );
    assert.deepEqual(committedWrites[1].currentDocument, { exists: true });

    // Doc C: full overwrite without updateMask after earlier delete
    assert.equal(committedWrites[2].updateMask, undefined);
    assert.deepEqual(decodeDocumentFields(committedWrites[2].update.fields), { recreated: true });

    // Read-before-write enforcement throws immediately and rolls back without retrying
    const prevBegins = beginCount;
    rollbackTxIds.length = 0;
    await assert.rejects(
      () =>
        client.runTransaction(async (tx) => {
          tx.set('licenses', 'lic_coalesce', { status: 'written_first' });
          await tx.get('licenses', 'lic_coalesce');
        }),
      (err: unknown) =>
        err instanceof FirestoreRestError && err.code === 'invalid-argument' && err.status === 400
    );
    assert.equal(beginCount, prevBegins + 1);
    assert.deepEqual(rollbackTxIds, [`tx_edge_${beginCount}`]);

    console.log('  ✓ Passed transaction tx.get/begin retries, coalescing, jitter & read-before-write checks.');
  }

  // -----------------------------------------------------------------------
  // TEST 10: OAuth isolate caching, rotation, concurrent 401 refresh & TTL clamping
  // -----------------------------------------------------------------------
  console.log('Test 10: OAuth isolate cache sharing, rotation, concurrent refresh safety & TTL clamping...');
  {
    clearIsolateOAuthTokenCache();
    const creds = {
      projectId: TARGET_FIREBASE_PROJECT_ID,
      databaseId: TARGET_FIRESTORE_DATABASE_ID,
      clientEmail: sampleClientEmail,
      privateKey: privateKeyPem,
    };

    const p1 = getSharedGoogleOAuthTokenProvider(creds);
    const p2 = getSharedGoogleOAuthTokenProvider({ ...creds });
    assert.equal(p1, p2);

    const { privateKeyPem: rotatedPem } = await generateEphemeralServiceAccountPem();
    const p3 = getSharedGoogleOAuthTokenProvider({ ...creds, privateKey: rotatedPem });
    assert.notEqual(p3, p1);
    clearIsolateOAuthTokenCache();

    // Concurrent 401 invalidation race: 2 callers holding the same stale token trigger 1 refresh total
    let oauthSeq = 0;
    const nowMs = 1700000000 * 1000;
    const raceProvider = new GoogleOAuthTokenProvider(creds, {
      nowMsFn: () => nowMs,
      fetchFn: async () => {
        oauthSeq += 1;
        await new Promise((r) => setTimeout(r, 15));
        return jsonRes({ access_token: `tok_race_${oauthSeq}`, expires_in: 3600 });
      },
    });

    const initial = await raceProvider.getAccessToken();
    assert.equal(initial, 'tok_race_1');
    assert.equal(oauthSeq, 1);

    raceProvider.invalidateCache('tok_race_1');
    const firstRefreshPromise = raceProvider.getAccessToken(false);
    // Second concurrent 401 caller with same stale token should join the same refresh
    raceProvider.invalidateCache('tok_race_1');
    const secondRefreshPromise = raceProvider.getAccessToken(false);

    const [r1, r2] = await Promise.all([firstRefreshPromise, secondRefreshPromise]);
    assert.equal(r1, 'tok_race_2');
    assert.equal(r2, 'tok_race_2');
    assert.equal(oauthSeq, 2);

    // Non-forced in-flight vs explicit forced refresh should NOT allow older slow fetch to poison cache
    let slowResolve!: (res: Response) => void;
    let seq2 = 0;
    const overlapProvider = new GoogleOAuthTokenProvider(creds, {
      nowMsFn: () => nowMs,
      fetchFn: async () => {
        seq2 += 1;
        const idx = seq2;
        if (idx === 1) {
          return new Promise<Response>((resolve) => {
            slowResolve = resolve;
          });
        }
        return jsonRes({ access_token: `fast_fresh_${idx}`, expires_in: 3600 });
      },
    });

    const slowPromise = overlapProvider.getAccessToken(false);
    await new Promise((r) => setTimeout(r, 5));
    const forcedPromise = overlapProvider.getAccessToken(true);
    const forcedTok = await forcedPromise;
    assert.equal(forcedTok, 'fast_fresh_2');

    // Now resolve the older epoch fetch with a stale token; cache must retain `fast_fresh_2`
    slowResolve(jsonRes({ access_token: 'old_epoch_tok_1', expires_in: 3600 }));
    await slowPromise;
    assert.equal(await overlapProvider.getAccessToken(false), 'fast_fresh_2');

    // Invalid / low expires_in clamping (0, -5, 100) never caches a stale token
    let shortSeq = 0;
    const clampProvider = new GoogleOAuthTokenProvider(creds, {
      nowMsFn: () => nowMs,
      fetchFn: async () => {
        shortSeq += 1;
        const expiresValues = [0, -5, 100, 9999999];
        return jsonRes({
          access_token: `clamp_${shortSeq}`,
          expires_in: expiresValues[shortSeq - 1],
        });
      },
    });

    assert.equal(await clampProvider.getAccessToken(), 'clamp_1'); // expires_in: 0 -> not cached
    assert.equal(await clampProvider.getAccessToken(), 'clamp_2'); // expires_in: -5 -> not cached
    assert.equal(await clampProvider.getAccessToken(), 'clamp_3'); // expires_in: 100 <= 300 buffer -> not cached
    assert.equal(await clampProvider.getAccessToken(), 'clamp_4'); // expires_in: 9999999 -> clamped & cached
    assert.equal(await clampProvider.getAccessToken(), 'clamp_4'); // served from cache
    assert.equal(shortSeq, 4);

    console.log('  ✓ Passed OAuth isolate cache, concurrent refresh race & expires_in clamping checks.');
  }

  // -----------------------------------------------------------------------
  // TEST 11: Transient retry, pagination truncation error, query validation,
  //          base64url & binary extraction compatibility
  // -----------------------------------------------------------------------
  console.log('Test 11: Transient 503 retry, listDocuments truncation guard, query limits & binary helpers...');
  {
    const creds = {
      projectId: TARGET_FIREBASE_PROJECT_ID,
      databaseId: TARGET_FIRESTORE_DATABASE_ID,
      clientEmail: sampleClientEmail,
      privateKey: privateKeyPem,
    };

    let getAttempts = 0;
    const client = new FirestoreRestClient(creds, {
      maxTransientRetries: 1,
      baseRetryDelayMs: 5,
      randomFn: () => 0,
      sleepFn: async () => {},
      fetchFn: async (input) => {
        const url = String(input);
        if (url === 'https://oauth2.googleapis.com/token') {
          return jsonRes({ access_token: 'compat_tok', expires_in: 3600 });
        }
        if (url.endsWith('/documents/licenses/lic_503')) {
          getAttempts += 1;
          if (getAttempts === 1) {
            return jsonRes(
              { error: { code: 503, status: 'UNAVAILABLE', message: 'Backend temporarily unavailable' } },
              503
            );
          }
          return jsonRes({
            name: 'projects/zoya-updates/databases/(default)/documents/licenses/lic_503',
            fields: encodeDocumentFields({ id: 'lic_503', ok: true }),
          });
        }
        if (url.includes('/documents/truncated_col?')) {
          return jsonRes({
            documents: [
              {
                name: 'projects/zoya-updates/databases/(default)/documents/truncated_col/d1',
                fields: encodeDocumentFields({ n: 1 }),
              },
            ],
            nextPageToken: 'still_more_pages',
          });
        }
        throw new Error(`Unexpected mocked fetch call: ${url}`);
      },
    });

    // Transient 503 retries once automatically on non-tx read
    const recovered = await client.getDocument('licenses', 'lic_503');
    assert.equal(recovered.exists, true);
    assert.equal(recovered.data?.ok, true);
    assert.equal(getAttempts, 2);

    // runQuery rejects invalid non-positive / non-integer limits
    await assert.rejects(
      () => client.runQuery('licenses', { limit: 0 }),
      (err: unknown) => err instanceof FirestoreRestError && err.code === 'invalid-argument'
    );
    await assert.rejects(
      () => client.runQuery('licenses', { limit: -1 }),
      (err: unknown) => err instanceof FirestoreRestError && err.code === 'invalid-argument'
    );
    await assert.rejects(
      () => client.runQuery('licenses', { limit: 1.5 }),
      (err: unknown) => err instanceof FirestoreRestError && err.code === 'invalid-argument'
    );

    // listDocuments throws OUT_OF_RANGE when maxPages is exhausted with nextPageToken remaining
    await assert.rejects(
      () => client.listDocuments('truncated_col', { maxPages: 1 }),
      (err: unknown) =>
        err instanceof FirestoreRestError &&
        err.firestoreStatus === 'OUT_OF_RANGE' &&
        err.code === 'out-of-range'
    );

    // Base64url + whitespace decoding & extractWorkerBinaryBytes compatibility
    const sampleBytes = new Uint8Array([0xfb, 0xff, 0x3e, 0x01, 0x99]);
    const base64urlWithSpaces = ` ${Buffer.from(sampleBytes).toString('base64url')} \n`;
    assert.deepEqual(decodeBytesBase64(base64urlWithSpaces), sampleBytes);

    assert.deepEqual(extractWorkerBinaryBytes(sampleBytes), sampleBytes);
    assert.deepEqual(extractWorkerBinaryBytes(sampleBytes.buffer), sampleBytes);
    assert.deepEqual(extractWorkerBinaryBytes({ toUint8Array: () => sampleBytes }), sampleBytes);
    assert.deepEqual(extractWorkerBinaryBytes({ toBuffer: () => Buffer.from(sampleBytes) }), sampleBytes);
    assert.deepEqual(extractWorkerBinaryBytes(base64urlWithSpaces), sampleBytes);
    assert.equal(extractWorkerBinaryBytes(null), null);

    console.log('  ✓ Passed transient retry, truncation guard, query limit validation & binary extraction checks.');
  }

  // -----------------------------------------------------------------------
  // TEST 12: Strict Staging Firebase Project Isolation (ZOYA_ENVIRONMENT === "staging")
  // -----------------------------------------------------------------------
  console.log('Test 12: Strict staging Firebase project isolation (JSON & split credential paths)...');
  {
    const stagingEmail = 'firebase-adminsdk-stg@zoya-updates-staging.iam.gserviceaccount.com';
    const prodEmail = 'firebase-adminsdk-prod@zoya-updates.iam.gserviceaccount.com';
    const otherEmail = 'firebase-adminsdk-other@other-firebase-proj.iam.gserviceaccount.com';

    const validStagingJson = JSON.stringify({
      project_id: STAGING_FIREBASE_PROJECT_ID,
      client_email: stagingEmail,
      private_key: privateKeyPem,
    });
    const validStagingB64 = Buffer.from(validStagingJson, 'utf-8').toString('base64');
    const prodJson = JSON.stringify({
      project_id: TARGET_FIREBASE_PROJECT_ID,
      client_email: prodEmail,
      private_key: privateKeyPem,
    });
    const otherJson = JSON.stringify({
      project_id: 'other-firebase-proj',
      client_email: otherEmail,
      private_key: privateKeyPem,
    });
    const missingProjectJson = JSON.stringify({
      client_email: stagingEmail,
      private_key: privateKeyPem,
    });
    const legacyStudioJson = JSON.stringify({
      project_id: 'distinguished-arena-4wr9b',
      client_email: stagingEmail,
      private_key: privateKeyPem,
    });
    const spoofedEmailJson = JSON.stringify({
      project_id: STAGING_FIREBASE_PROJECT_ID,
      client_email: prodEmail,
      private_key: privateKeyPem,
    });

    // 1. Correct staging credentials accepted (raw JSON, base64 JSON, and split vars)
    const stgRaw = resolveWorkerServiceAccountCredentials({
      ZOYA_ENVIRONMENT: 'staging',
      FIREBASE_PROJECT_ID: STAGING_FIREBASE_PROJECT_ID,
      FIREBASE_SERVICE_ACCOUNT_JSON: validStagingJson,
    });
    assert.ok(stgRaw);
    assert.equal(stgRaw.projectId, STAGING_FIREBASE_PROJECT_ID);
    assert.equal(stgRaw.databaseId, TARGET_FIRESTORE_DATABASE_ID);
    assert.equal(stgRaw.clientEmail, stagingEmail);

    const stgB64 = resolveWorkerServiceAccountCredentials({
      ZOYA_ENVIRONMENT: 'STAGING',
      FIREBASE_PROJECT_ID: STAGING_FIREBASE_PROJECT_ID,
      FIREBASE_SERVICE_ACCOUNT_JSON: validStagingB64,
    });
    assert.ok(stgB64);
    assert.equal(stgB64.projectId, STAGING_FIREBASE_PROJECT_ID);

    const stgSplit = resolveWorkerServiceAccountCredentials({
      ZOYA_ENVIRONMENT: 'staging',
      FIREBASE_PROJECT_ID: STAGING_FIREBASE_PROJECT_ID,
      FIREBASE_CLIENT_EMAIL: stagingEmail,
      FIREBASE_PRIVATE_KEY: privateKeyPem.replace(/\n/g, '\\n'),
    });
    assert.ok(stgSplit);
    assert.equal(stgSplit.projectId, STAGING_FIREBASE_PROJECT_ID);
    assert.equal(stgSplit.clientEmail, stagingEmail);

    // 2. Production credentials explicitly rejected in staging (JSON & split paths)
    assert.equal(
      resolveWorkerServiceAccountCredentials({
        ZOYA_ENVIRONMENT: 'staging',
        FIREBASE_PROJECT_ID: STAGING_FIREBASE_PROJECT_ID,
        FIREBASE_SERVICE_ACCOUNT_JSON: prodJson,
      }),
      null
    );
    assert.equal(
      resolveWorkerServiceAccountCredentials({
        ZOYA_ENVIRONMENT: 'staging',
        FIREBASE_PROJECT_ID: TARGET_FIREBASE_PROJECT_ID,
        FIREBASE_SERVICE_ACCOUNT_JSON: prodJson,
      }),
      null
    );
    assert.equal(
      resolveWorkerServiceAccountCredentials({
        ZOYA_ENVIRONMENT: 'staging',
        FIREBASE_PROJECT_ID: TARGET_FIREBASE_PROJECT_ID,
        FIREBASE_CLIENT_EMAIL: prodEmail,
        FIREBASE_PRIVATE_KEY: privateKeyPem,
      }),
      null
    );
    assert.equal(
      resolveWorkerServiceAccountCredentials({
        ZOYA_ENVIRONMENT: 'staging',
        FIREBASE_PROJECT_ID: STAGING_FIREBASE_PROJECT_ID,
        FIREBASE_CLIENT_EMAIL: prodEmail,
        FIREBASE_PRIVATE_KEY: privateKeyPem,
      }),
      null
    );
    assert.equal(
      resolveWorkerServiceAccountCredentials({
        ZOYA_ENVIRONMENT: 'staging',
        FIREBASE_PROJECT_ID: STAGING_FIREBASE_PROJECT_ID,
        FIREBASE_CLIENT_EMAIL: 'zoya-updates@appspot.gserviceaccount.com',
        FIREBASE_PRIVATE_KEY: privateKeyPem,
      }),
      null
    );
    assert.equal(
      resolveWorkerServiceAccountCredentials({
        ZOYA_ENVIRONMENT: 'staging',
        FIREBASE_PROJECT_ID: STAGING_FIREBASE_PROJECT_ID,
        FIREBASE_SERVICE_ACCOUNT_JSON: spoofedEmailJson,
      }),
      null
    );

    // Bad staging JSON must NOT silently fall through to split vars
    assert.equal(
      resolveWorkerServiceAccountCredentials({
        ZOYA_ENVIRONMENT: 'staging',
        FIREBASE_PROJECT_ID: STAGING_FIREBASE_PROJECT_ID,
        FIREBASE_SERVICE_ACCOUNT_JSON: prodJson,
        FIREBASE_CLIENT_EMAIL: stagingEmail,
        FIREBASE_PRIVATE_KEY: privateKeyPem,
      }),
      null
    );

    // 3. Mismatched or non-staging project IDs rejected (JSON & split paths)
    assert.equal(
      resolveWorkerServiceAccountCredentials({
        ZOYA_ENVIRONMENT: 'staging',
        FIREBASE_PROJECT_ID: 'other-firebase-proj',
        FIREBASE_SERVICE_ACCOUNT_JSON: validStagingJson,
      }),
      null
    );
    assert.equal(
      resolveWorkerServiceAccountCredentials({
        ZOYA_ENVIRONMENT: 'staging',
        FIREBASE_PROJECT_ID: STAGING_FIREBASE_PROJECT_ID,
        FIREBASE_SERVICE_ACCOUNT_JSON: otherJson,
      }),
      null
    );
    assert.equal(
      resolveWorkerServiceAccountCredentials({
        ZOYA_ENVIRONMENT: 'staging',
        FIREBASE_PROJECT_ID: 'other-firebase-proj',
        FIREBASE_SERVICE_ACCOUNT_JSON: otherJson,
      }),
      null
    );
    assert.equal(
      resolveWorkerServiceAccountCredentials({
        ZOYA_ENVIRONMENT: 'staging',
        FIREBASE_PROJECT_ID: 'other-firebase-proj',
        FIREBASE_CLIENT_EMAIL: otherEmail,
        FIREBASE_PRIVATE_KEY: privateKeyPem,
      }),
      null
    );
    assert.equal(
      resolveWorkerServiceAccountCredentials({
        ZOYA_ENVIRONMENT: 'staging',
        FIREBASE_PROJECT_ID: STAGING_FIREBASE_PROJECT_ID,
        FIREBASE_CLIENT_EMAIL: otherEmail,
        FIREBASE_PRIVATE_KEY: privateKeyPem,
      }),
      null
    );
    assert.equal(
      resolveWorkerServiceAccountCredentials({
        ZOYA_ENVIRONMENT: 'staging',
        FIREBASE_PROJECT_ID: STAGING_FIREBASE_PROJECT_ID,
        FIREBASE_SERVICE_ACCOUNT_JSON: legacyStudioJson,
      }),
      null
    );

    // 4. Missing project ID rejected (never defaults or silently overrides)
    assert.equal(
      resolveWorkerServiceAccountCredentials({
        ZOYA_ENVIRONMENT: 'staging',
        FIREBASE_SERVICE_ACCOUNT_JSON: validStagingJson,
      }),
      null
    );
    assert.equal(
      resolveWorkerServiceAccountCredentials({
        ZOYA_ENVIRONMENT: 'staging',
        FIREBASE_PROJECT_ID: '',
        FIREBASE_SERVICE_ACCOUNT_JSON: validStagingJson,
      }),
      null
    );
    assert.equal(
      resolveWorkerServiceAccountCredentials({
        ZOYA_ENVIRONMENT: 'staging',
        FIREBASE_PROJECT_ID: STAGING_FIREBASE_PROJECT_ID,
        FIREBASE_SERVICE_ACCOUNT_JSON: missingProjectJson,
      }),
      null
    );
    assert.equal(
      resolveWorkerServiceAccountCredentials({
        ZOYA_ENVIRONMENT: 'staging',
        FIREBASE_CLIENT_EMAIL: stagingEmail,
        FIREBASE_PRIVATE_KEY: privateKeyPem,
      }),
      null
    );

    // Fail closed before adapter creation or any OAuth/network call
    let unexpectedFetchCalls = 0;
    const blockedAdapter = createWorkerFirestoreAdapterFromEnv(
      {
        ZOYA_ENVIRONMENT: 'staging',
        FIREBASE_PROJECT_ID: STAGING_FIREBASE_PROJECT_ID,
        FIREBASE_SERVICE_ACCOUNT_JSON: prodJson,
      },
      {
        fetchFn: async () => {
          unexpectedFetchCalls += 1;
          throw new Error('Should never perform OAuth or Firestore network call');
        },
      }
    );
    assert.equal(blockedAdapter, null);
    assert.equal(unexpectedFetchCalls, 0);

    // 5. Production environment behavior unchanged (explicit 'production' & omitted)
    const prodResolvedExplicit = resolveWorkerServiceAccountCredentials({
      ZOYA_ENVIRONMENT: 'production',
      FIREBASE_SERVICE_ACCOUNT_JSON: prodJson,
    });
    assert.ok(prodResolvedExplicit);
    assert.equal(prodResolvedExplicit.projectId, TARGET_FIREBASE_PROJECT_ID);

    const prodResolvedDefault = resolveWorkerServiceAccountCredentials({
      FIREBASE_SERVICE_ACCOUNT_JSON: legacyStudioJson,
    });
    assert.ok(prodResolvedDefault);
    assert.equal(prodResolvedDefault.projectId, TARGET_FIREBASE_PROJECT_ID);

    const prodResolvedSplit = resolveWorkerServiceAccountCredentials({
      ZOYA_ENVIRONMENT: 'production',
      FIREBASE_CLIENT_EMAIL: prodEmail,
      FIREBASE_PRIVATE_KEY: privateKeyPem,
    });
    assert.ok(prodResolvedSplit);
    assert.equal(prodResolvedSplit.projectId, TARGET_FIREBASE_PROJECT_ID);

    console.log('  ✓ Passed strict staging Firebase project isolation & production preservation checks.');
  }

  console.log('\nALL CLOUDFLARE FIRESTORE REST ADAPTER TESTS PASSED SUCCESSFULLY!');
}

runTests().catch((err) => {
  console.error('Test suite failed:', err);
  process.exit(1);
});
