import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createAdminToken } from '../server/worker/admin/auth';
import { hashSessionId, signSessionCookieValue } from '../server/worker/auth/crypto';
import { USER_SESSION_COOKIE_NAME } from '../server/worker/auth/userAuth';
import type { WorkerFirestoreAdapter } from '../server/worker/firestore/adapter';
import type { FetchLike } from '../server/worker/firestore/auth';
import { resolveWorkerServiceAccountCredentials } from '../server/worker/firestore/auth';
import {
  CashfreeConfigError,
  computeCashfreeWebhookSignature,
  getCashfreeConfig,
} from '../server/worker/payments/cashfreeClient';
import { resetWorkerRateLimits } from '../server/worker/rateLimit';
import { handleWorkerApiRequest } from '../server/worker/router';
import type { WorkerEnv, WorkerExecutionContext } from '../server/worker/types';

const SITE_ORIGIN = 'https://zoya.voicehq.workers.dev';
const TEST_SESSION_SECRET = 'test_session_secret_0123456789abcdef0123456789abcdef';
const TEST_ENCRYPTION_SECRET = 'test_license_enc_secret_0123456789abcdef0123456789';
const TEST_ADMIN_PIN = '847291';
const TEST_ADMIN_JWT_SECRET = 'test_admin_jwt_secret_0123456789abcdef0123456789abcdef';
const TEST_CF_CLIENT_ID = 'PROD_CF_APP_ID_123456';
const TEST_CF_SECRET_KEY = 'cfsk_ma_prod_secret_key_for_unit_tests_only_987654321';

function generateTestEs256PrivatePem(): string {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
}

const TEST_ES256_PRIVATE_PEM = generateTestEs256PrivatePem();

function makeBaseEnv(overrides?: Partial<WorkerEnv>): WorkerEnv {
  return {
    ZOYA_ENVIRONMENT: 'production',
    PUBLIC_SITE_URL: SITE_ORIGIN,
    FIREBASE_PROJECT_ID: 'zoya-updates',
    FIRESTORE_DATABASE_ID: '(default)',
    SESSION_SECRET: TEST_SESSION_SECRET,
    LICENSE_KEY_ENCRYPTION_SECRET: TEST_ENCRYPTION_SECRET,
    ENTITLEMENT_ES256_PRIVATE_KEY: TEST_ES256_PRIVATE_PEM,
    ZOYA_ADMIN_PIN: TEST_ADMIN_PIN,
    ADMIN_JWT_SECRET: TEST_ADMIN_JWT_SECRET,
    CASHFREE_ENV: 'production',
    CASHFREE_API_VERSION: '2025-01-01',
    CASHFREE_CLIENT_ID: TEST_CF_CLIENT_ID,
    CASHFREE_SECRET_KEY: TEST_CF_SECRET_KEY,
    ...overrides,
  };
}

function makeCtx(): WorkerExecutionContext {
  return {
    waitUntil() {},
  };
}

/**
 * Concurrency-aware mock Firestore adapter that enforces `{ exists: false }` preconditions
 * atomically at commit time (simulating multi-isolate contention on Cloud Firestore).
 */
function createStrictMockFirestoreAdapter() {
  const collections = new Map<string, Map<string, Record<string, any>>>();
  let commitQueue: Promise<void> = Promise.resolve();

  const getCol = (name: string) => {
    let col = collections.get(name);
    if (!col) {
      col = new Map();
      collections.set(name, col);
    }
    return col;
  };

  const applyPrecondition = (
    col: Map<string, Record<string, any>>,
    docId: string,
    existsFlag?: boolean
  ) => {
    if (existsFlag === false && col.has(docId)) {
      throw new Error(`ALREADY_EXISTS: Document ${docId} already exists (precondition failed).`);
    }
    if (existsFlag === true && !col.has(docId)) {
      throw new Error(`FAILED_PRECONDITION: Document ${docId} does not exist.`);
    }
  };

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
        data: structuredClone(data),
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
        data: data ? structuredClone(data) : undefined,
      };
    },
    async batchGetDocuments(refs) {
      return Promise.all(
        refs.map((r) => adapter.getDocumentById(r.collectionName, r.docId))
      );
    },
    async queryDocumentsEq(collectionName, field, value, maxResults = 1) {
      const out: Array<{ id: string; data: Record<string, any> }> = [];
      for (const [id, data] of getCol(collectionName).entries()) {
        if (data[field] === value) {
          out.push({ id, data: structuredClone(data) });
          if (out.length >= maxResults) break;
        }
      }
      return out;
    },
    async setDocumentById(collectionName, docId, data, options) {
      const col = getCol(collectionName);
      applyPrecondition(col, docId, options?.precondition?.exists);
      if (options?.merge) {
        col.set(docId, { ...(col.get(docId) || {}), ...structuredClone(data) });
      } else {
        col.set(docId, structuredClone(data));
      }
    },
    async deleteDocumentById(collectionName, docId) {
      getCol(collectionName).delete(docId);
    },
    async runTransaction(fn) {
      const stagedWrites: Array<{
        collectionName: string;
        docId: string;
        data?: Record<string, any>;
        delete?: boolean;
        merge?: boolean;
        existsPrecondition?: boolean;
      }> = [];

      const result = await fn({
        async get(collectionName, docId) {
          // Yield to encourage interleaved async execution in concurrency tests
          await Promise.resolve();
          const data = getCol(collectionName).get(docId);
          return {
            exists: Boolean(data),
            id: docId,
            data: data ? structuredClone(data) : undefined,
          };
        },
        set(collectionName, docId, data, options) {
          stagedWrites.push({
            collectionName,
            docId,
            data: structuredClone(data),
            merge: options?.merge,
            existsPrecondition: options?.precondition?.exists,
          });
        },
        delete(collectionName, docId, options) {
          stagedWrites.push({
            collectionName,
            docId,
            delete: true,
            existsPrecondition: options?.precondition?.exists,
          });
        },
      });

      // Atomic commit phase serialized across concurrent callers (validating ALL preconditions first)
      await new Promise<void>((resolve, reject) => {
        commitQueue = commitQueue.then(() => {
          try {
            for (const op of stagedWrites) {
              applyPrecondition(getCol(op.collectionName), op.docId, op.existsPrecondition);
            }
            for (const op of stagedWrites) {
              const col = getCol(op.collectionName);
              if (op.delete) {
                col.delete(op.docId);
              } else if (op.merge) {
                col.set(op.docId, { ...(col.get(op.docId) || {}), ...(op.data || {}) });
              } else {
                col.set(op.docId, op.data || {});
              }
            }
            resolve();
          } catch (err) {
            reject(err);
          }
        });
      });

      return result;
    },
  };

  return { adapter, collections, getCol };
}

async function seedUserSession(params: {
  collections: Map<string, Map<string, Record<string, any>>>;
  userSub: string;
  email: string;
  name: string;
  nowMs: number;
}): Promise<string> {
  const users = params.collections.get('users') || new Map();
  params.collections.set('users', users);
  users.set(params.userSub, {
    id: params.userSub,
    googleSub: params.userSub,
    email: params.email,
    emailVerified: true,
    name: params.name,
    picture: null,
    provider: 'google',
    createdAt: new Date(params.nowMs).toISOString(),
    updatedAt: new Date(params.nowMs).toISOString(),
    lastLoginAt: new Date(params.nowMs).toISOString(),
  });

  const sessionId = `sess_${params.userSub}_${crypto.randomBytes(24).toString('hex')}`;
  const sessionHash = await hashSessionId(sessionId);
  const sessions = params.collections.get('user_sessions') || new Map();
  params.collections.set('user_sessions', sessions);
  sessions.set(sessionHash, {
    sessionIdHash: sessionHash,
    userSub: params.userSub,
    email: params.email,
    createdAt: new Date(params.nowMs).toISOString(),
    expiresAt: new Date(params.nowMs + 3600_000).toISOString(),
    lastSeenAt: new Date(params.nowMs).toISOString(),
    revoked: false,
    userAgentHash: null,
  });

  const signed = await signSessionCookieValue(sessionId, TEST_SESSION_SECRET);
  return `${USER_SESSION_COOKIE_NAME}=${signed}`;
}

function nodeSignCashfreeWebhook(timestamp: string, rawBody: string, secretKey: string): string {
  return crypto
    .createHmac('sha256', secretKey)
    .update(`${timestamp}${rawBody}`)
    .digest('base64');
}

function buildWebhookPayload(params: {
  eventType?: string;
  orderId: string;
  orderAmount?: number;
  orderCurrency?: string;
  cfPaymentId: string;
  paymentStatus?: string;
  paymentAmount?: number;
  paymentCurrency?: string;
  paymentMessage?: string;
}): string {
  return JSON.stringify({
    type: params.eventType ?? 'PAYMENT_SUCCESS_WEBHOOK',
    event_time: '2026-12-31T12:00:00+05:30',
    data: {
      order: {
        order_id: params.orderId,
        order_amount: params.orderAmount ?? 299,
        order_currency: params.orderCurrency ?? 'INR',
      },
      payment: {
        cf_payment_id: params.cfPaymentId,
        payment_status: params.paymentStatus ?? 'SUCCESS',
        payment_amount: params.paymentAmount ?? 299,
        payment_currency: params.paymentCurrency ?? 'INR',
        payment_message: params.paymentMessage ?? 'Simulated payment success',
      },
    },
  });
}

async function runTests() {
  let passed = 0;
  const nowMs = Date.UTC(2026, 11, 31, 12, 0, 0);
  const nowFn = () => nowMs;

  const check = async (name: string, fn: () => Promise<void>) => {
    resetWorkerRateLimits();
    await fn();
    passed += 1;
    console.log(`PASS: ${name}`);
  };

  // 1. Official Cashfree WebCrypto HMAC-SHA256 Base64 signature parity with Node crypto
  await check('Webhook signature parity with Node crypto HMAC-SHA256 Base64', async () => {
    const ts = String(nowMs);
    const body = buildWebhookPayload({ orderId: 'zoya_ord_test_1', cfPaymentId: '50111' });
    const workerSig = await computeCashfreeWebhookSignature(ts, body, TEST_CF_SECRET_KEY);
    const nodeSig = nodeSignCashfreeWebhook(ts, body, TEST_CF_SECRET_KEY);
    assert.equal(workerSig, nodeSig);
  });

  // 2. Fail-closed configuration validation (production-only)
  await check('Sandbox/invalid env, missing/sandbox credentials, and malformed API version fail closed', async () => {
    // Sandbox and unknown environments strictly rejected
    for (const badEnv of ['', 'sandbox', 'staging', 'prod', 'live', 'preview']) {
      assert.throws(
        () => getCashfreeConfig(makeBaseEnv({ CASHFREE_ENV: badEnv })),
        (err: unknown) =>
          err instanceof CashfreeConfigError && err.code === 'CASHFREE_INVALID_ENVIRONMENT'
      );
    }

    // Missing credentials rejected
    assert.throws(
      () => getCashfreeConfig(makeBaseEnv({ CASHFREE_ENV: 'production', CASHFREE_CLIENT_ID: '' })),
      (err: unknown) =>
        err instanceof CashfreeConfigError && err.code === 'CASHFREE_NOT_CONFIGURED'
    );
    assert.throws(
      () => getCashfreeConfig(makeBaseEnv({ CASHFREE_ENV: 'production', CASHFREE_SECRET_KEY: '' })),
      (err: unknown) =>
        err instanceof CashfreeConfigError && err.code === 'CASHFREE_NOT_CONFIGURED'
    );

    // Malformed API version rejected
    for (const badVer of ['2025-13-01', '2025-02-30', 'v1', '2025/01/01']) {
      assert.throws(
        () => getCashfreeConfig(makeBaseEnv({ CASHFREE_API_VERSION: badVer })),
        (err: unknown) =>
          err instanceof CashfreeConfigError && err.code === 'CASHFREE_INVALID_API_VERSION'
      );
    }

    // Sandbox/test credential prefixes rejected fail-closed
    assert.throws(
      () =>
        getCashfreeConfig(
          makeBaseEnv({
            CASHFREE_ENV: 'production',
            CASHFREE_CLIENT_ID: 'TEST_CF_APP_ID_123456',
            CASHFREE_SECRET_KEY: 'cfsk_ma_prod_secret_123',
          })
        ),
      (err: unknown) =>
        err instanceof CashfreeConfigError &&
        err.code === 'CASHFREE_CREDENTIAL_ENVIRONMENT_MISMATCH'
    );
    assert.throws(
      () =>
        getCashfreeConfig(
          makeBaseEnv({
            CASHFREE_ENV: 'production',
            CASHFREE_CLIENT_ID: 'PROD_APP_ID_123456',
            CASHFREE_SECRET_KEY: 'cfsk_ma_test_secret_123',
          })
        ),
      (err: unknown) =>
        err instanceof CashfreeConfigError &&
        err.code === 'CASHFREE_CREDENTIAL_ENVIRONMENT_MISMATCH'
    );

    // Valid production config resolves production endpoint & preserves 2025-01-01
    const prodCfg = getCashfreeConfig(
      makeBaseEnv({
        CASHFREE_ENV: 'production',
        CASHFREE_CLIENT_ID: 'PROD_CF_APP_ID_987654',
        CASHFREE_SECRET_KEY: 'cfsk_ma_prod_secret_key_for_unit_test_only_987654321',
      })
    );
    assert.equal(prodCfg.environment, 'production');
    assert.equal(prodCfg.baseUrl, 'https://api.cashfree.com/pg');
    assert.equal(prodCfg.apiVersion, '2025-01-01');
  });

  // 3. Google session auth & CSRF protection mandatory
  await check('Unauthenticated and cross-origin order requests rejected', async () => {
    const { adapter, collections } = createStrictMockFirestoreAdapter();
    const env = makeBaseEnv();
    const unauthRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/payments/cashfree/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: SITE_ORIGIN },
        body: JSON.stringify({ customerPhone: '9876543210' }),
      }),
      env,
      makeCtx(),
      { firestore: adapter, nowMsFn: nowFn }
    );
    assert.equal(unauthRes.status, 401);

    const cookie = await seedUserSession({
      collections,
      userSub: 'google_sub_csrf',
      email: 'csrf@example.com',
      name: 'CSRF User',
      nowMs,
    });
    const csrfRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/payments/cashfree/orders`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://evil.example.com',
          Cookie: cookie,
        },
        body: JSON.stringify({ customerPhone: '9876543210' }),
      }),
      env,
      makeCtx(),
      { firestore: adapter, nowMsFn: nowFn }
    );
    assert.equal(csrfRes.status, 403);
  });

  // 4. Amount & currency tampering blocked before calling Cashfree
  await check('Client amount/currency/discount tampering rejected with 400', async () => {
    const { adapter, collections } = createStrictMockFirestoreAdapter();
    const cookie = await seedUserSession({
      collections,
      userSub: 'google_sub_tamper',
      email: 'tamper@example.com',
      name: 'Tamper User',
      nowMs,
    });
    let cfCalled = false;
    const mockFetch: FetchLike = async () => {
      cfCalled = true;
      return new Response('{}', { status: 200 });
    };

    for (const badBody of [
      { customerPhone: '9876543210', amount: 1 },
      { customerPhone: '9876543210', order_amount: 100 },
      { customerPhone: '9876543210', currency: 'USD' },
      { customerPhone: '9876543210', discount: 298 },
    ]) {
      const res = await handleWorkerApiRequest(
        new Request(`${SITE_ORIGIN}/api/payments/cashfree/orders`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: SITE_ORIGIN,
            Cookie: cookie,
          },
          body: JSON.stringify(badBody),
        }),
        makeBaseEnv(),
        makeCtx(),
        { firestore: adapter, fetchFn: mockFetch, nowMsFn: nowFn }
      );
      assert.equal(res.status, 400);
      const data = (await res.json()) as any;
      assert.equal(data.code, 'AMOUNT_TAMPERING_DETECTED');
    }
    assert.equal(cfCalled, false);
  });

  // 5. Order creation locks ₹299 INR + webhook valid/invalid/expired/reformatted signatures
  await check('Webhook signature validation: valid issues license, invalid/missing/expired/reformatted rejected', async () => {
    const { adapter, collections, getCol } = createStrictMockFirestoreAdapter();
    const cookie = await seedUserSession({
      collections,
      userSub: 'google_sub_buyer1',
      email: 'buyer1@example.com',
      name: 'Buyer One',
      nowMs,
    });

    let sentCfPayload: any = null;
    let sentCfUrl = '';
    const mockFetch: FetchLike = async (input, init) => {
      sentCfUrl = String(input);
      assert.equal(sentCfUrl, 'https://api.cashfree.com/pg/orders');
      const headers = new Headers(init?.headers);
      assert.equal(headers.get('x-client-id'), TEST_CF_CLIENT_ID);
      assert.equal(headers.get('x-client-secret'), TEST_CF_SECRET_KEY);
      assert.equal(headers.get('x-api-version'), '2025-01-01');
      const idempotencyKey = headers.get('x-idempotency-key') || '';
      assert.match(
        idempotencyKey,
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
      );
      sentCfPayload = JSON.parse(String(init?.body || '{}'));
      assert.notEqual(idempotencyKey, sentCfPayload.order_id);
      assert.match(sentCfPayload.order_id, /^zoya_ord_\d+_[0-9a-f]{10}$/);
      return new Response(
        JSON.stringify({
          order_id: sentCfPayload.order_id,
          cf_order_id: 'cf_ord_9001',
          order_amount: 299,
          order_currency: 'INR',
          order_status: 'ACTIVE',
          payment_session_id: 'session_prod_abc123',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const createRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/payments/cashfree/orders`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: SITE_ORIGIN,
          Cookie: cookie,
        },
        body: JSON.stringify({ customerPhone: '+91 98765 43210' }),
      }),
      makeBaseEnv(),
      makeCtx(),
      { firestore: adapter, fetchFn: mockFetch, nowMsFn: nowFn }
    );
    assert.equal(createRes.status, 201);
    assert.equal(sentCfPayload.order_amount, 299);
    assert.equal(sentCfPayload.order_currency, 'INR');
    const created = (await createRes.json()) as any;
    const orderId = created.order.orderId as string;
    assert.equal(created.order.amount, 299);
    assert.equal(created.order.environment, 'production');
    // Ensure raw secrets never leak
    assert.equal(JSON.stringify(created).includes(TEST_CF_SECRET_KEY), false);

    const rawBody = buildWebhookPayload({ orderId, cfPaymentId: 'pay_1001' });
    const ts = String(nowMs);
    const validSig = nodeSignCashfreeWebhook(ts, rawBody, TEST_CF_SECRET_KEY);

    // Invalid signature
    const badSigRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/payments/cashfree/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-webhook-timestamp': ts,
          'x-webhook-signature': 'invalid_sig_base64==',
        },
        body: rawBody,
      }),
      makeBaseEnv(),
      makeCtx(),
      { firestore: adapter, nowMsFn: nowFn }
    );
    assert.equal(badSigRes.status, 401);

    // Missing headers
    const missingSigRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/payments/cashfree/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: rawBody,
      }),
      makeBaseEnv(),
      makeCtx(),
      { firestore: adapter, nowMsFn: nowFn }
    );
    assert.equal(missingSigRes.status, 401);

    // Reformatted JSON breaks raw body signature
    const reformattedBody = JSON.stringify(JSON.parse(rawBody), null, 2);
    const reformattedRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/payments/cashfree/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-webhook-timestamp': ts,
          'x-webhook-signature': validSig,
        },
        body: reformattedBody,
      }),
      makeBaseEnv(),
      makeCtx(),
      { firestore: adapter, nowMsFn: nowFn }
    );
    assert.equal(reformattedRes.status, 401);

    // Expired timestamp (>5 min old)
    const oldTs = String(nowMs - 6 * 60 * 1000);
    const oldSig = nodeSignCashfreeWebhook(oldTs, rawBody, TEST_CF_SECRET_KEY);
    const expiredRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/payments/cashfree/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-webhook-timestamp': oldTs,
          'x-webhook-signature': oldSig,
        },
        body: rawBody,
      }),
      makeBaseEnv(),
      makeCtx(),
      { firestore: adapter, nowMsFn: nowFn }
    );
    assert.equal(expiredRes.status, 401);
    assert.equal(((await expiredRes.json()) as any).reason, 'timestamp_expired');

    // Valid webhook signature issues exactly 1 license
    const okRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/payments/cashfree/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-webhook-timestamp': ts,
          'x-webhook-signature': validSig,
        },
        body: rawBody,
      }),
      makeBaseEnv(),
      makeCtx(),
      { firestore: adapter, nowMsFn: nowFn }
    );
    assert.equal(okRes.status, 200);
    const okJson = (await okRes.json()) as any;
    assert.equal(okJson.licenseIssued, true);
    assert.equal(okJson.duplicate, false);
    assert.equal(getCol('licenses').size, 1);
    assert.equal(getCol('payment_orders').get(orderId)?.status, 'FULFILLED');

    // Duplicate webhook replay returns 200 duplicate:true without creating another license
    const replayRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/payments/cashfree/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-webhook-timestamp': ts,
          'x-webhook-signature': validSig,
        },
        body: rawBody,
      }),
      makeBaseEnv(),
      makeCtx(),
      { firestore: adapter, nowMsFn: nowFn }
    );
    assert.equal(replayRes.status, 200);
    const replayJson = (await replayRes.json()) as any;
    assert.equal(replayJson.duplicate, true);
    assert.equal(replayJson.licenseIssued, false);
    assert.equal(getCol('licenses').size, 1);

    // Failed webhook must NOT downgrade fulfilled order
    const failedBody = buildWebhookPayload({
      eventType: 'PAYMENT_FAILED_WEBHOOK',
      orderId,
      cfPaymentId: 'pay_failed_after_ok',
      paymentStatus: 'FAILED',
    });
    const failedSig = nodeSignCashfreeWebhook(ts, failedBody, TEST_CF_SECRET_KEY);
    const failedRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/payments/cashfree/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-webhook-timestamp': ts,
          'x-webhook-signature': failedSig,
        },
        body: failedBody,
      }),
      makeBaseEnv(),
      makeCtx(),
      { firestore: adapter, nowMsFn: nowFn }
    );
    assert.equal(failedRes.status, 200);
    assert.equal(getCol('payment_orders').get(orderId)?.status, 'FULFILLED');

    // Duplicate order creation blocked for same Google account
    const dupOrderRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/payments/cashfree/orders`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: SITE_ORIGIN,
          Cookie: cookie,
        },
        body: JSON.stringify({ customerPhone: '9876543210' }),
      }),
      makeBaseEnv(),
      makeCtx(),
      { firestore: adapter, fetchFn: mockFetch, nowMsFn: nowFn }
    );
    assert.equal(dupOrderRes.status, 409);
    assert.equal(((await dupOrderRes.json()) as any).code, 'LICENSE_ALREADY_OWNED');

    // Issued license appears on Account Dashboard, reveals cleanly, and activates on Android!
    const dashRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/account/dashboard`, {
        method: 'GET',
        headers: { Cookie: cookie },
      }),
      makeBaseEnv(),
      makeCtx(),
      { firestore: adapter, nowMsFn: nowFn }
    );
    assert.equal(dashRes.status, 200);
    const dashJson = (await dashRes.json()) as any;
    assert.equal(dashJson.licenseSummary.hasLicense, true);
    assert.equal(dashJson.licenseSummary.license.matchMethod, 'user_sub');

    const revealRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/account/license/reveal`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: SITE_ORIGIN,
          Cookie: cookie,
        },
        body: JSON.stringify({ licenseId: dashJson.licenseSummary.license.id }),
      }),
      makeBaseEnv(),
      makeCtx(),
      { firestore: adapter, nowMsFn: nowFn }
    );
    assert.equal(revealRes.status, 200);
    const revealedKey = ((await revealRes.json()) as any).licenseKey as string;
    assert.match(revealedKey, /^ZOYA-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);

    const activateRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/licenses/activate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          licenseKey: revealedKey,
          deviceInfo: {
            deviceId: 'android_dev_cashfree_001',
            deviceModel: 'Pixel 8',
            androidVersion: '15',
            appVersion: '1.0.13',
          },
        }),
      }),
      makeBaseEnv(),
      makeCtx(),
      { firestore: adapter, nowMsFn: nowFn }
    );
    assert.equal(activateRes.status, 200);
    assert.equal(((await activateRes.json()) as any).valid, true);
  });

  // 6. Webhook amount mismatch refuses license issuance
  await check('Signed webhook with mismatched payment amount marks AMOUNT_MISMATCH and issues no license', async () => {
    const { adapter, collections, getCol } = createStrictMockFirestoreAdapter();
    const cookie = await seedUserSession({
      collections,
      userSub: 'google_sub_mismatch',
      email: 'mismatch@example.com',
      name: 'Mismatch User',
      nowMs,
    });
    const mockFetch: FetchLike = async (_url, init) => {
      const parsed = JSON.parse(String(init?.body || '{}'));
      return new Response(
        JSON.stringify({
          order_id: parsed.order_id,
          cf_order_id: 'cf_ord_mismatch',
          order_amount: 299,
          order_currency: 'INR',
          order_status: 'ACTIVE',
          payment_session_id: 'session_mismatch_1',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const createRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/payments/cashfree/orders`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: SITE_ORIGIN,
          Cookie: cookie,
        },
        body: JSON.stringify({ customerPhone: '9876543210' }),
      }),
      makeBaseEnv(),
      makeCtx(),
      { firestore: adapter, fetchFn: mockFetch, nowMsFn: nowFn }
    );
    const orderId = ((await createRes.json()) as any).order.orderId as string;

    const badAmountBody = buildWebhookPayload({
      orderId,
      cfPaymentId: 'pay_wrong_amt',
      orderAmount: 1,
      paymentAmount: 1,
    });
    const ts = String(nowMs);
    const sig = nodeSignCashfreeWebhook(ts, badAmountBody, TEST_CF_SECRET_KEY);
    const res = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/payments/cashfree/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-webhook-timestamp': ts,
          'x-webhook-signature': sig,
        },
        body: badAmountBody,
      }),
      makeBaseEnv(),
      makeCtx(),
      { firestore: adapter, nowMsFn: nowFn }
    );
    assert.equal(res.status, 200);
    const data = (await res.json()) as any;
    assert.equal(data.status, 'amount_mismatch');
    assert.equal(data.licenseIssued, false);
    assert.equal(getCol('licenses').size, 0);
    assert.equal(getCol('payment_orders').get(orderId)?.status, 'AMOUNT_MISMATCH');
  });

  // 7. Concurrent webhook + server-side verification race condition yields EXACTLY 1 license
  await check('Concurrent webhook and server-side verification create exactly 1 license', async () => {
    const { adapter, collections, getCol } = createStrictMockFirestoreAdapter();
    const cookie = await seedUserSession({
      collections,
      userSub: 'google_sub_race',
      email: 'race@example.com',
      name: 'Race Condition User',
      nowMs,
    });

    const mockFetch: FetchLike = async (url, init) => {
      const urlStr = String(url);
      if (init?.method === 'POST' && urlStr.endsWith('/pg/orders')) {
        const parsed = JSON.parse(String(init.body || '{}'));
        return new Response(
          JSON.stringify({
            order_id: parsed.order_id,
            cf_order_id: 'cf_ord_race',
            order_amount: 299,
            order_currency: 'INR',
            order_status: 'ACTIVE',
            payment_session_id: 'session_race_1',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (urlStr.endsWith('/payments')) {
        return new Response(
          JSON.stringify([
            {
              cf_payment_id: 'pay_race_777',
              payment_status: 'SUCCESS',
              payment_amount: 299,
              payment_currency: 'INR',
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      const id = urlStr.split('/').pop();
      return new Response(
        JSON.stringify({
          order_id: id,
          order_status: 'PAID',
          order_amount: 299,
          order_currency: 'INR',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const createRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/payments/cashfree/orders`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: SITE_ORIGIN,
          Cookie: cookie,
        },
        body: JSON.stringify({ customerPhone: '9876543210' }),
      }),
      makeBaseEnv(),
      makeCtx(),
      { firestore: adapter, fetchFn: mockFetch, nowMsFn: nowFn }
    );
    const orderId = ((await createRes.json()) as any).order.orderId as string;

    const rawBody = buildWebhookPayload({ orderId, cfPaymentId: 'pay_race_777' });
    const ts = String(nowMs);
    const sig = nodeSignCashfreeWebhook(ts, rawBody, TEST_CF_SECRET_KEY);

    const [webhookRes, verifyRes] = await Promise.all([
      handleWorkerApiRequest(
        new Request(`${SITE_ORIGIN}/api/payments/cashfree/webhook`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-webhook-timestamp': ts,
            'x-webhook-signature': sig,
          },
          body: rawBody,
        }),
        makeBaseEnv(),
        makeCtx(),
        { firestore: adapter, fetchFn: mockFetch, nowMsFn: nowFn }
      ),
      handleWorkerApiRequest(
        new Request(`${SITE_ORIGIN}/api/payments/cashfree/verify`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: SITE_ORIGIN,
            Cookie: cookie,
          },
          body: JSON.stringify({ orderId }),
        }),
        makeBaseEnv(),
        makeCtx(),
        { firestore: adapter, fetchFn: mockFetch, nowMsFn: nowFn }
      ),
    ]);

    assert.equal(webhookRes.status, 200);
    assert.equal(verifyRes.status, 200);
    assert.equal(getCol('licenses').size, 1);
    assert.equal(getCol('payment_claims').size, 1);
    assert.equal(getCol('payment_user_locks').size, 1);
    assert.equal(getCol('payment_orders').get(orderId)?.status, 'FULFILLED');
  });

  // 8. Browser redirect / unpaid verify never issues license & cross-user status check blocked
  await check('Unpaid order verification refuses issuance and blocks other users from inspecting order', async () => {
    const { adapter, collections, getCol } = createStrictMockFirestoreAdapter();
    const ownerCookie = await seedUserSession({
      collections,
      userSub: 'google_sub_owner',
      email: 'owner@example.com',
      name: 'Owner User',
      nowMs,
    });
    const otherCookie = await seedUserSession({
      collections,
      userSub: 'google_sub_other',
      email: 'other@example.com',
      name: 'Other User',
      nowMs,
    });

    const mockFetch: FetchLike = async (url, init) => {
      const urlStr = String(url);
      if (init?.method === 'POST') {
        const parsed = JSON.parse(String(init.body || '{}'));
        return new Response(
          JSON.stringify({
            order_id: parsed.order_id,
            cf_order_id: 'cf_ord_unpaid',
            order_amount: 299,
            order_currency: 'INR',
            order_status: 'ACTIVE',
            payment_session_id: 'session_unpaid_1',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (urlStr.endsWith('/payments')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          order_id: urlStr.split('/').pop(),
          order_status: 'ACTIVE',
          order_amount: 299,
          order_currency: 'INR',
        }),
        { status: 200 }
      );
    };

    const createRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/payments/cashfree/orders`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: SITE_ORIGIN,
          Cookie: ownerCookie,
        },
        body: JSON.stringify({ customerPhone: '9876543210' }),
      }),
      makeBaseEnv(),
      makeCtx(),
      { firestore: adapter, fetchFn: mockFetch, nowMsFn: nowFn }
    );
    const orderId = ((await createRes.json()) as any).order.orderId as string;

    // Owner checks status with fake browser query params -> still PENDING, 0 licenses
    const statusRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/payments/cashfree/orders/${orderId}/status?paid=true`, {
        method: 'GET',
        headers: { Cookie: ownerCookie },
      }),
      makeBaseEnv(),
      makeCtx(),
      { firestore: adapter, fetchFn: mockFetch, nowMsFn: nowFn }
    );
    assert.equal(statusRes.status, 200);
    assert.equal(((await statusRes.json()) as any).order.status, 'PENDING');
    assert.equal(getCol('licenses').size, 0);

    // Other user forbidden from inspecting order
    const otherRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/payments/cashfree/orders/${orderId}/status`, {
        method: 'GET',
        headers: { Cookie: otherCookie },
      }),
      makeBaseEnv(),
      makeCtx(),
      { firestore: adapter, fetchFn: mockFetch, nowMsFn: nowFn }
    );
    assert.equal(otherRes.status, 403);
  });

  // 9. Duplicate payment ID claimed across two different orders issues only 1 license
  await check('Duplicate cf_payment_id or second order for same user cannot issue a second license', async () => {
    const { adapter, collections, getCol } = createStrictMockFirestoreAdapter();
    await seedUserSession({
      collections,
      userSub: 'google_sub_dup_pay',
      email: 'duppay@example.com',
      name: 'Dup Pay User',
      nowMs,
    });

    const orders = getCol('payment_orders');
    orders.set('zoya_ord_dup_1', {
      orderId: 'zoya_ord_dup_1',
      cfOrderId: 'cf1',
      paymentSessionId: 's1',
      environment: 'production',
      amount: 299,
      currency: 'INR',
      status: 'PENDING',
      userSub: 'google_sub_dup_pay',
      customerEmail: 'duppay@example.com',
      customerName: 'Dup Pay User',
      customerPhoneLast4: '3210',
      licenseId: null,
      maskedKey: null,
      cfPaymentId: null,
      fulfilledAt: null,
      fulfilledBy: null,
      failureReason: null,
      mismatchDetails: null,
      createdAt: new Date(nowMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + 1800_000).toISOString(),
    });
    orders.set('zoya_ord_dup_2', {
      ...orders.get('zoya_ord_dup_1')!,
      orderId: 'zoya_ord_dup_2',
      cfOrderId: 'cf2',
      paymentSessionId: 's2',
    });

    const ts = String(nowMs);
    const body1 = buildWebhookPayload({ orderId: 'zoya_ord_dup_1', cfPaymentId: 'pay_shared_1' });
    const body2 = buildWebhookPayload({ orderId: 'zoya_ord_dup_2', cfPaymentId: 'pay_shared_1' });
    const body3 = buildWebhookPayload({ orderId: 'zoya_ord_dup_2', cfPaymentId: 'pay_second_2' });

    const r1 = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/payments/cashfree/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-webhook-timestamp': ts,
          'x-webhook-signature': nodeSignCashfreeWebhook(ts, body1, TEST_CF_SECRET_KEY),
        },
        body: body1,
      }),
      makeBaseEnv(),
      makeCtx(),
      { firestore: adapter, nowMsFn: nowFn }
    );
    assert.equal(r1.status, 200);
    assert.equal(((await r1.json()) as any).licenseIssued, true);

    const r2 = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/payments/cashfree/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-webhook-timestamp': ts,
          'x-webhook-signature': nodeSignCashfreeWebhook(ts, body2, TEST_CF_SECRET_KEY),
        },
        body: body2,
      }),
      makeBaseEnv(),
      makeCtx(),
      { firestore: adapter, nowMsFn: nowFn }
    );
    assert.equal(r2.status, 200);
    assert.equal(((await r2.json()) as any).status, 'duplicate_payment');

    const r3 = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/payments/cashfree/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-webhook-timestamp': ts,
          'x-webhook-signature': nodeSignCashfreeWebhook(ts, body3, TEST_CF_SECRET_KEY),
        },
        body: body3,
      }),
      makeBaseEnv(),
      makeCtx(),
      { firestore: adapter, nowMsFn: nowFn }
    );
    assert.equal(r3.status, 200);
    assert.equal(((await r3.json()) as any).status, 'duplicate_user_license');
    assert.equal(getCol('licenses').size, 1);
    assert.equal(getCol('payment_orders').get('zoya_ord_dup_2')?.status, 'DUPLICATE_PAYMENT');
  });

  // 10. Existing manual admin license issuance regression
  await check('Existing manual admin license issuance, reveal, and activation unchanged', async () => {
    const { adapter, getCol } = createStrictMockFirestoreAdapter();
    const env = makeBaseEnv();
    const adminToken = await createAdminToken(
      { email: 'riyajulansari113b@gmail.com', name: 'MD Riyajul Ansari', role: 'admin' },
      env,
      nowMs
    );

    const createRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/admin/licenses`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          customerName: 'Manual Customer',
          customerEmail: 'manual@example.com',
          licenseType: 'Lifetime',
        }),
      }),
      env,
      makeCtx(),
      { firestore: adapter, nowMsFn: nowFn }
    );
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as any;
    assert.equal(created.success, true);
    assert.match(created.generatedKey, /^ZOYA-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    assert.equal(created.license.status, 'unactivated');
    assert.equal(getCol('licenses').size, 1);

    const revealRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/admin/licenses/${created.license.id}/key`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}` },
      }),
      env,
      makeCtx(),
      { firestore: adapter, nowMsFn: nowFn }
    );
    assert.equal(revealRes.status, 200);
    assert.equal(((await revealRes.json()) as any).licenseKey, created.generatedKey);

    const activateRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/licenses/activate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          licenseKey: created.generatedKey,
          deviceInfo: {
            deviceId: 'android_manual_dev_001',
            deviceModel: 'Realme P1 5G',
            androidVersion: '14',
            appVersion: '1.0.13',
          },
        }),
      }),
      env,
      makeCtx(),
      { firestore: adapter, nowMsFn: nowFn }
    );
    assert.equal(activateRes.status, 200);
    assert.equal(((await activateRes.json()) as any).valid, true);
  });

  // 11. Strict fail-closed validation on missing/mismatched Cashfree order creation responses
  await check('Order creation fails closed when Cashfree omits or mismatches order_id, order_amount, or order_currency', async () => {
    const { adapter, collections, getCol } = createStrictMockFirestoreAdapter();
    const cookie = await seedUserSession({
      collections,
      userSub: 'google_sub_invalid_resp',
      email: 'invalidresp@example.com',
      name: 'Invalid Resp User',
      nowMs,
    });

    const badPayloads = [
      (orderId: string) => ({ order_amount: 299, order_currency: 'INR', payment_session_id: 'sess_1' }), // missing order_id
      (orderId: string) => ({ order_id: 'zoya_ord_wrong_999', order_amount: 299, order_currency: 'INR', payment_session_id: 'sess_1' }), // mismatched order_id
      (orderId: string) => ({ order_id: orderId, order_currency: 'INR', payment_session_id: 'sess_1' }), // missing order_amount
      (orderId: string) => ({ order_id: orderId, order_amount: 1, order_currency: 'INR', payment_session_id: 'sess_1' }), // wrong order_amount
      (orderId: string) => ({ order_id: orderId, order_amount: 299, payment_session_id: 'sess_1' }), // missing order_currency
      (orderId: string) => ({ order_id: orderId, order_amount: 299, order_currency: 'USD', payment_session_id: 'sess_1' }), // wrong order_currency
      (orderId: string) => ({ order_id: orderId, order_amount: 299, order_currency: 'INR', payment_session_id: '   ' }), // empty session id
    ];

    for (const buildBad of badPayloads) {
      const mockFetch: FetchLike = async (_url, init) => {
        const reqBody = JSON.parse(String(init?.body || '{}'));
        return new Response(JSON.stringify(buildBad(reqBody.order_id)), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      };

      const res = await handleWorkerApiRequest(
        new Request(`${SITE_ORIGIN}/api/payments/cashfree/orders`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: SITE_ORIGIN,
            Cookie: cookie,
          },
          body: JSON.stringify({ customerPhone: '9876543210' }),
        }),
        makeBaseEnv(),
        makeCtx(),
        { firestore: adapter, fetchFn: mockFetch, nowMsFn: nowFn }
      );
      assert.equal(res.status, 502);
      const data = (await res.json()) as any;
      assert.equal(data.code, 'CASHFREE_ORDER_RESPONSE_INVALID');
    }

    // All reserved write-ahead docs were transitioned cleanly to FAILED
    const savedOrders = Array.from(getCol('payment_orders').values());
    assert.equal(savedOrders.length, badPayloads.length);
    for (const doc of savedOrders) {
      assert.equal(doc.status, 'FAILED');
    }
  });

  // 12. Write-ahead persistence eliminates orphan Cashfree orders on Firestore failures
  await check('Write-ahead persistence prevents orphan Cashfree orders on both pre- and post-Cashfree DB failures', async () => {
    // Case A: Initial write-ahead reserve fails -> Cashfree must NEVER be called
    {
      const { adapter, collections } = createStrictMockFirestoreAdapter();
      const cookie = await seedUserSession({
        collections,
        userSub: 'google_sub_reserve_fail',
        email: 'reservefail@example.com',
        name: 'Reserve Fail',
        nowMs,
      });

      const failingReserveAdapter: WorkerFirestoreAdapter = {
        ...adapter,
        async setDocumentById(collectionName, docId, data, options) {
          if (collectionName === 'payment_orders') {
            throw new Error('Simulated Firestore write failure before Cashfree call');
          }
          return adapter.setDocumentById(collectionName, docId, data, options);
        },
      };

      let cashfreeCalled = false;
      const mockFetch: FetchLike = async () => {
        cashfreeCalled = true;
        return new Response('{}', { status: 200 });
      };

      const res = await handleWorkerApiRequest(
        new Request(`${SITE_ORIGIN}/api/payments/cashfree/orders`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: SITE_ORIGIN,
            Cookie: cookie,
          },
          body: JSON.stringify({ customerPhone: '9876543210' }),
        }),
        makeBaseEnv(),
        makeCtx(),
        { firestore: failingReserveAdapter, fetchFn: mockFetch, nowMsFn: nowFn }
      );
      assert.equal(res.status, 503);
      assert.equal(cashfreeCalled, false);
    }

    // Case B: Post-Cashfree attach transaction fails -> order STILL exists in Firestore so webhook fulfills cleanly
    {
      const { adapter, collections, getCol } = createStrictMockFirestoreAdapter();
      const cookie = await seedUserSession({
        collections,
        userSub: 'google_sub_attach_fail',
        email: 'attachfail@example.com',
        name: 'Attach Fail',
        nowMs,
      });

      let capturedOrderId = '';
      const mockFetch: FetchLike = async (_url, init) => {
        const reqBody = JSON.parse(String(init?.body || '{}'));
        capturedOrderId = reqBody.order_id;
        return new Response(
          JSON.stringify({
            order_id: capturedOrderId,
            cf_order_id: 'cf_ord_attach_fail',
            order_amount: 299,
            order_currency: 'INR',
            order_status: 'ACTIVE',
            payment_session_id: 'sess_attach_fail_1',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      };

      const failingAttachAdapter: WorkerFirestoreAdapter = {
        ...adapter,
        async runTransaction(fn) {
          throw new Error('Simulated Firestore transient error during attach');
        },
      };

      const res = await handleWorkerApiRequest(
        new Request(`${SITE_ORIGIN}/api/payments/cashfree/orders`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: SITE_ORIGIN,
            Cookie: cookie,
          },
          body: JSON.stringify({ customerPhone: '9876543210' }),
        }),
        makeBaseEnv(),
        makeCtx(),
        { firestore: failingAttachAdapter, fetchFn: mockFetch, nowMsFn: nowFn }
      );
      assert.equal(res.status, 503);
      assert.equal(((await res.json()) as any).code, 'ORDER_PERSISTENCE_FAILED');

      // Reserved order MUST exist in Firestore (no orphan order!)
      assert.equal(getCol('payment_orders').get(capturedOrderId)?.status, 'PENDING');

      // Subsequent verified webhook fulfills cleanly using normal adapter
      const rawBody = buildWebhookPayload({
        orderId: capturedOrderId,
        cfPaymentId: 'pay_recovered_attach_1',
      });
      const ts = String(nowMs);
      const sig = nodeSignCashfreeWebhook(ts, rawBody, TEST_CF_SECRET_KEY);
      const webhookRes = await handleWorkerApiRequest(
        new Request(`${SITE_ORIGIN}/api/payments/cashfree/webhook`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-webhook-timestamp': ts,
            'x-webhook-signature': sig,
          },
          body: rawBody,
        }),
        makeBaseEnv(),
        makeCtx(),
        { firestore: adapter, nowMsFn: nowFn }
      );
      assert.equal(webhookRes.status, 200);
      assert.equal(((await webhookRes.json()) as any).licenseIssued, true);
      assert.equal(getCol('licenses').size, 1);
      assert.equal(getCol('payment_orders').get(capturedOrderId)?.status, 'FULFILLED');
    }
  });

  // 13. Precondition conflict handler re-reads payment_user_locks/{userSub}
  await check('Precondition conflict handler re-reads payment_user_locks for both duplicate and winning orders', async () => {
    const { adapter, collections, getCol } = createStrictMockFirestoreAdapter();
    await seedUserSession({
      collections,
      userSub: 'google_sub_lock_conflict',
      email: 'lockconflict@example.com',
      name: 'Lock Conflict User',
      nowMs,
    });

    const baseOrder = {
      cfOrderId: 'cf_lock',
      paymentSessionId: 'sess_lock',
      environment: 'production',
      amount: 299,
      currency: 'INR',
      status: 'PENDING',
      userSub: 'google_sub_lock_conflict',
      customerEmail: 'lockconflict@example.com',
      customerName: 'Lock Conflict User',
      customerPhoneLast4: '3210',
      licenseId: null,
      maskedKey: null,
      cfPaymentId: null,
      fulfilledAt: null,
      fulfilledBy: null,
      failureReason: null,
      mismatchDetails: null,
      createdAt: new Date(nowMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + 1800_000).toISOString(),
    };

    getCol('payment_orders').set('zoya_ord_win_1', { ...baseOrder, orderId: 'zoya_ord_win_1' });
    getCol('payment_orders').set('zoya_ord_lose_2', { ...baseOrder, orderId: 'zoya_ord_lose_2' });
    getCol('payment_user_locks').set('google_sub_lock_conflict', {
      userSub: 'google_sub_lock_conflict',
      orderId: 'zoya_ord_win_1',
      licenseId: 'lic_existing_win_1',
      cfPaymentId: 'pay_win_1',
      environment: 'production',
      createdAt: new Date(nowMs).toISOString(),
    });

    // Simulate a raw ALREADY_EXISTS precondition failure on the FIRST runTransaction call
    let firstTx = true;
    const conflictAdapter: WorkerFirestoreAdapter = {
      ...adapter,
      async runTransaction(fn) {
        if (firstTx) {
          firstTx = false;
          throw new Error('ALREADY_EXISTS: payment_user_locks precondition failed');
        }
        return adapter.runTransaction(fn);
      },
    };

    const ts = String(nowMs);
    const loseBody = buildWebhookPayload({
      orderId: 'zoya_ord_lose_2',
      cfPaymentId: 'pay_lose_2',
    });
    const loseRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/payments/cashfree/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-webhook-timestamp': ts,
          'x-webhook-signature': nodeSignCashfreeWebhook(ts, loseBody, TEST_CF_SECRET_KEY),
        },
        body: loseBody,
      }),
      makeBaseEnv(),
      makeCtx(),
      { firestore: conflictAdapter, nowMsFn: nowFn }
    );
    assert.equal(loseRes.status, 200);
    const loseJson = (await loseRes.json()) as any;
    assert.equal(loseJson.status, 'duplicate_user_license');
    assert.equal(loseJson.duplicate, true);
    assert.equal(loseJson.licenseIssued, false);
    assert.equal(getCol('payment_orders').get('zoya_ord_lose_2')?.status, 'DUPLICATE_PAYMENT');

    // Same conflict on the winning order itself must return already_fulfilled (NOT DUPLICATE_PAYMENT)
    firstTx = true;
    const winBody = buildWebhookPayload({
      orderId: 'zoya_ord_win_1',
      cfPaymentId: 'pay_win_race_retry',
    });
    const winRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/payments/cashfree/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-webhook-timestamp': ts,
          'x-webhook-signature': nodeSignCashfreeWebhook(ts, winBody, TEST_CF_SECRET_KEY),
        },
        body: winBody,
      }),
      makeBaseEnv(),
      makeCtx(),
      { firestore: conflictAdapter, nowMsFn: nowFn }
    );
    assert.equal(winRes.status, 200);
    const winJson = (await winRes.json()) as any;
    assert.equal(winJson.status, 'already_fulfilled');
    assert.equal(winJson.duplicate, true);
    assert.notEqual(getCol('payment_orders').get('zoya_ord_win_1')?.status, 'DUPLICATE_PAYMENT');
  });

  // 14. Malformed percent-encoding in status endpoint returns 400 INVALID_ORDER_ID
  await check('Malformed percent-encoding in order status route returns HTTP 400 INVALID_ORDER_ID', async () => {
    const { adapter, collections } = createStrictMockFirestoreAdapter();
    const cookie = await seedUserSession({
      collections,
      userSub: 'google_sub_bad_uri',
      email: 'baduri@example.com',
      name: 'Bad URI User',
      nowMs,
    });

    const res = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/payments/cashfree/orders/%E0%A4%A/status`, {
        method: 'GET',
        headers: { Cookie: cookie },
      }),
      makeBaseEnv(),
      makeCtx(),
      { firestore: adapter, nowMsFn: nowFn }
    );
    assert.equal(res.status, 400);
    const data = (await res.json()) as any;
    assert.equal(data.code, 'INVALID_ORDER_ID');
  });

  // 15. Multiple successful payments selection is deterministic and fails closed on mismatch
  await check('Multiple successful payments pick earliest valid payment deterministically and fail closed on any amount mismatch', async () => {
    // Case A: Two valid ₹299 INR SUCCESS payments out of order -> selects earliest payment_time
    {
      const { adapter, collections, getCol } = createStrictMockFirestoreAdapter();
      const cookie = await seedUserSession({
        collections,
        userSub: 'google_sub_multi_ok',
        email: 'multiok@example.com',
        name: 'Multi OK User',
        nowMs,
      });

      const orderId = 'zoya_ord_multi_ok_1';
      getCol('payment_orders').set(orderId, {
        orderId,
        cfOrderId: 'cf_multi_1',
        paymentSessionId: 'sess_multi_1',
        environment: 'production',
        amount: 299,
        currency: 'INR',
        status: 'PENDING',
        userSub: 'google_sub_multi_ok',
        customerEmail: 'multiok@example.com',
        customerName: 'Multi OK User',
        customerPhoneLast4: '3210',
        licenseId: null,
        maskedKey: null,
        cfPaymentId: null,
        fulfilledAt: null,
        fulfilledBy: null,
        failureReason: null,
        mismatchDetails: null,
        createdAt: new Date(nowMs).toISOString(),
        updatedAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(nowMs + 1800_000).toISOString(),
      });

      const mockFetch: FetchLike = async (url) => {
        if (String(url).endsWith('/payments')) {
          return new Response(
            JSON.stringify([
              {
                cf_payment_id: 'pay_z_later',
                payment_status: 'SUCCESS',
                payment_amount: 299,
                payment_currency: 'INR',
                payment_time: '2026-12-31T12:05:00Z',
              },
              {
                cf_payment_id: 'pay_b_earliest_tie',
                payment_status: 'SUCCESS',
                payment_amount: 299,
                payment_currency: 'INR',
                payment_time: '2026-12-31T12:01:00Z',
              },
              {
                cf_payment_id: 'pay_a_earliest_tie',
                payment_status: 'SUCCESS',
                payment_amount: 299,
                payment_currency: 'INR',
                payment_time: '2026-12-31T12:01:00Z',
              },
            ]),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({
            order_id: orderId,
            order_status: 'PAID',
            order_amount: 299,
            order_currency: 'INR',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      };

      const res = await handleWorkerApiRequest(
        new Request(`${SITE_ORIGIN}/api/payments/cashfree/verify`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: SITE_ORIGIN,
            Cookie: cookie,
          },
          body: JSON.stringify({ orderId }),
        }),
        makeBaseEnv(),
        makeCtx(),
        { firestore: adapter, fetchFn: mockFetch, nowMsFn: nowFn }
      );
      assert.equal(res.status, 200);
      const data = (await res.json()) as any;
      assert.equal(data.order.status, 'FULFILLED');
      assert.equal(data.order.cfPaymentId, 'pay_a_earliest_tie');
      assert.equal(getCol('licenses').size, 1);
    }

    // Case B: Valid ₹299 payment + mismatched ₹1 SUCCESS payment -> fails closed with AMOUNT_MISMATCH
    {
      const { adapter, collections, getCol } = createStrictMockFirestoreAdapter();
      const cookie = await seedUserSession({
        collections,
        userSub: 'google_sub_multi_bad',
        email: 'multibad@example.com',
        name: 'Multi Bad User',
        nowMs,
      });

      const orderId = 'zoya_ord_multi_bad_1';
      getCol('payment_orders').set(orderId, {
        orderId,
        cfOrderId: 'cf_multi_bad',
        paymentSessionId: 'sess_multi_bad',
        environment: 'production',
        amount: 299,
        currency: 'INR',
        status: 'PENDING',
        userSub: 'google_sub_multi_bad',
        customerEmail: 'multibad@example.com',
        customerName: 'Multi Bad User',
        customerPhoneLast4: '3210',
        licenseId: null,
        maskedKey: null,
        cfPaymentId: null,
        fulfilledAt: null,
        fulfilledBy: null,
        failureReason: null,
        mismatchDetails: null,
        createdAt: new Date(nowMs).toISOString(),
        updatedAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(nowMs + 1800_000).toISOString(),
      });

      const mockFetch: FetchLike = async (url) => {
        if (String(url).endsWith('/payments')) {
          return new Response(
            JSON.stringify([
              {
                cf_payment_id: 'pay_ok_299',
                payment_status: 'SUCCESS',
                payment_amount: 299,
                payment_currency: 'INR',
                payment_time: '2026-12-31T12:00:00Z',
              },
              {
                cf_payment_id: 'pay_bad_1',
                payment_status: 'SUCCESS',
                payment_amount: 1,
                payment_currency: 'INR',
                payment_time: '2026-12-31T12:02:00Z',
              },
            ]),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({
            order_id: orderId,
            order_status: 'PAID',
            order_amount: 299,
            order_currency: 'INR',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      };

      const res = await handleWorkerApiRequest(
        new Request(`${SITE_ORIGIN}/api/payments/cashfree/verify`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: SITE_ORIGIN,
            Cookie: cookie,
          },
          body: JSON.stringify({ orderId }),
        }),
        makeBaseEnv(),
        makeCtx(),
        { firestore: adapter, fetchFn: mockFetch, nowMsFn: nowFn }
      );
      assert.equal(res.status, 400);
      assert.equal(((await res.json()) as any).code, 'AMOUNT_MISMATCH');
      assert.equal(getCol('licenses').size, 0);
      assert.equal(getCol('payment_orders').get(orderId)?.status, 'AMOUNT_MISMATCH');
    }
  });

  // 16. Cashfree Dashboard WEBHOOK test event handling (signed 200 even before Firestore readiness; strict 401 on bad/missing/expired sig; PAYMENT_SUCCESS_WEBHOOK still requires Firestore)
  await check('Signed WEBHOOK test event returns 200 without Firestore, rejects unsigned/invalid/expired with 401, and keeps Firestore mandatory for PAYMENT_SUCCESS_WEBHOOK', async () => {
    const testPayload = JSON.stringify({
      type: 'WEBHOOK',
      event_time: '2026-12-31T12:00:00.000Z',
      data: {
        test_object: {
          test_key: 'test_value',
        },
      },
    });
    const ts = String(nowMs);
    const validSig = nodeSignCashfreeWebhook(ts, testPayload, TEST_CF_SECRET_KEY);

    // Valid signed WEBHOOK test event returns 200 even when Firestore is unavailable (null)
    const okRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/payments/cashfree/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-webhook-timestamp': ts,
          'x-webhook-signature': validSig,
        },
        body: testPayload,
      }),
      makeBaseEnv(),
      makeCtx(),
      { firestore: null, nowMsFn: nowFn }
    );
    assert.equal(okRes.status, 200);
    const okJson = (await okRes.json()) as any;
    assert.equal(okJson.received, true);
    assert.equal(okJson.eventType, 'WEBHOOK');
    assert.equal(okJson.licenseIssued, false);

    // Missing signature -> 401
    const missingRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/payments/cashfree/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: testPayload,
      }),
      makeBaseEnv(),
      makeCtx(),
      { firestore: null, nowMsFn: nowFn }
    );
    assert.equal(missingRes.status, 401);
    assert.equal(((await missingRes.json()) as any).reason, 'missing_headers');

    // Invalid signature -> 401
    const invalidRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/payments/cashfree/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-webhook-timestamp': ts,
          'x-webhook-signature': 'invalid_dashboard_sig==',
        },
        body: testPayload,
      }),
      makeBaseEnv(),
      makeCtx(),
      { firestore: null, nowMsFn: nowFn }
    );
    assert.equal(invalidRes.status, 401);
    assert.equal(((await invalidRes.json()) as any).reason, 'invalid_signature');

    // Expired timestamp (>5 min old) -> 401
    const oldTs = String(nowMs - 6 * 60 * 1000);
    const oldSig = nodeSignCashfreeWebhook(oldTs, testPayload, TEST_CF_SECRET_KEY);
    const expiredRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/payments/cashfree/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-webhook-timestamp': oldTs,
          'x-webhook-signature': oldSig,
        },
        body: testPayload,
      }),
      makeBaseEnv(),
      makeCtx(),
      { firestore: null, nowMsFn: nowFn }
    );
    assert.equal(expiredRes.status, 401);
    assert.equal(((await expiredRes.json()) as any).reason, 'timestamp_expired');

    // Actual PAYMENT_SUCCESS_WEBHOOK still requires Firestore readiness (503 when null)
    const payPayload = buildWebhookPayload({
      orderId: 'zoya_ord_no_db_1',
      cfPaymentId: 'pay_no_db_1',
    });
    const paySig = nodeSignCashfreeWebhook(ts, payPayload, TEST_CF_SECRET_KEY);
    const payRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/payments/cashfree/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-webhook-timestamp': ts,
          'x-webhook-signature': paySig,
        },
        body: payPayload,
      }),
      makeBaseEnv(),
      makeCtx(),
      { firestore: null, nowMsFn: nowFn }
    );
    assert.equal(payRes.status, 503);
  });

  // 17. Admin-only DELETE /api/admin/licenses/:id enforces auth, CSRF, revoked-only status, immediate dashboard removal, scoping, and preserves financial records
  await check('Admin DELETE revoked license enforces auth/CSRF/revoked-only, removes from Account Dashboard immediately, scopes strictly, and preserves financial records', async () => {
    const { adapter, collections, getCol } = createStrictMockFirestoreAdapter();
    const env = makeBaseEnv();
    const adminToken = await createAdminToken(
      { email: 'riyajulansari113b@gmail.com', name: 'MD Riyajul Ansari', role: 'admin' },
      env,
      nowMs
    );

    const cookieA = await seedUserSession({
      collections,
      userSub: 'google_sub_del_user_a',
      email: 'usera.del@example.com',
      name: 'User A',
      nowMs,
    });
    const cookieB = await seedUserSession({
      collections,
      userSub: 'google_sub_del_user_b',
      email: 'userb.del@example.com',
      name: 'User B',
      nowMs,
    });

    let cfSeq = 0;
    const mockFetch: FetchLike = async (_input, init) => {
      cfSeq += 1;
      const body = JSON.parse(String(init?.body || '{}'));
      return new Response(
        JSON.stringify({
          order_id: body.order_id,
          cf_order_id: `cf_ord_del_${cfSeq}`,
          order_amount: 299,
          order_currency: 'INR',
          order_status: 'ACTIVE',
          payment_session_id: `session_del_${cfSeq}`,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const purchaseAndFulfill = async (cookie: string, phone: string, cfPaymentId: string) => {
      const createRes = await handleWorkerApiRequest(
        new Request(`${SITE_ORIGIN}/api/payments/cashfree/orders`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: SITE_ORIGIN,
            Cookie: cookie,
          },
          body: JSON.stringify({ customerPhone: phone }),
        }),
        env,
        makeCtx(),
        { firestore: adapter, fetchFn: mockFetch, nowMsFn: nowFn }
      );
      assert.equal(createRes.status, 201);
      const created = (await createRes.json()) as any;
      const orderId = created.order.orderId as string;

      const rawBody = buildWebhookPayload({ orderId, cfPaymentId });
      const ts = String(nowMs);
      const sig = nodeSignCashfreeWebhook(ts, rawBody, TEST_CF_SECRET_KEY);
      const whRes = await handleWorkerApiRequest(
        new Request(`${SITE_ORIGIN}/api/payments/cashfree/webhook`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-webhook-timestamp': ts,
            'x-webhook-signature': sig,
          },
          body: rawBody,
        }),
        env,
        makeCtx(),
        { firestore: adapter, nowMsFn: nowFn }
      );
      assert.equal(whRes.status, 200);
      const whJson = (await whRes.json()) as any;
      assert.equal(whJson.licenseIssued, true);

      const dashRes = await handleWorkerApiRequest(
        new Request(`${SITE_ORIGIN}/api/account/dashboard`, {
          method: 'GET',
          headers: { Cookie: cookie },
        }),
        env,
        makeCtx(),
        { firestore: adapter, nowMsFn: nowFn }
      );
      assert.equal(dashRes.status, 200);
      const dashJson = (await dashRes.json()) as any;
      assert.equal(dashJson.licenseSummary.hasLicense, true);
      return { orderId, licenseId: dashJson.licenseSummary.license.id as string };
    };

    const userAPurchase = await purchaseAndFulfill(cookieA, '+91 98765 00001', 'pay_del_a_1');
    const userBPurchase = await purchaseAndFulfill(cookieB, '+91 98765 00002', 'pay_del_b_1');

    // Reveal & activate User B's license so we verify active licenses are protected & untouched
    const revealB = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/account/license/reveal`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: SITE_ORIGIN,
          Cookie: cookieB,
        },
        body: JSON.stringify({ licenseId: userBPurchase.licenseId }),
      }),
      env,
      makeCtx(),
      { firestore: adapter, nowMsFn: nowFn }
    );
    const keyB = ((await revealB.json()) as any).licenseKey as string;
    const actB = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/licenses/activate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          licenseKey: keyB,
          deviceInfo: {
            deviceId: 'android_del_b_dev',
            deviceModel: 'Pixel 9',
            androidVersion: '15',
            appVersion: '1.0.13',
          },
        }),
      }),
      env,
      makeCtx(),
      { firestore: adapter, nowMsFn: nowFn }
    );
    assert.equal(actB.status, 200);

    // Unauthenticated DELETE -> 401
    const unauthRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/admin/licenses/${userAPurchase.licenseId}`, {
        method: 'DELETE',
      }),
      env,
      makeCtx(),
      { firestore: adapter, nowMsFn: nowFn }
    );
    assert.equal(unauthRes.status, 401);

    // Customer session cookie (non-admin) -> 401
    const userAsAdminRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/admin/licenses/${userAPurchase.licenseId}`, {
        method: 'DELETE',
        headers: { Cookie: cookieA, Origin: SITE_ORIGIN },
      }),
      env,
      makeCtx(),
      { firestore: adapter, nowMsFn: nowFn }
    );
    assert.equal(userAsAdminRes.status, 401);

    // Cookie-authenticated admin cross-origin DELETE -> 403 CSRF_ORIGIN_MISMATCH
    const csrfRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/admin/licenses/${userAPurchase.licenseId}`, {
        method: 'DELETE',
        headers: {
          Cookie: `zoya_admin_token=${adminToken}`,
          Origin: 'https://evil.example.com',
        },
      }),
      env,
      makeCtx(),
      { firestore: adapter, nowMsFn: nowFn }
    );
    assert.equal(csrfRes.status, 403);
    assert.equal(((await csrfRes.json()) as any).code, 'CSRF_ORIGIN_MISMATCH');

    // DELETE on /api/admin/licenses/:id/key -> 405
    const keyDelRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/admin/licenses/${userAPurchase.licenseId}/key`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${adminToken}` },
      }),
      env,
      makeCtx(),
      { firestore: adapter, nowMsFn: nowFn }
    );
    assert.equal(keyDelRes.status, 405);

    // DELETE on unactivated license -> 409 LICENSE_NOT_REVOKED
    const unactDelRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/admin/licenses/${userAPurchase.licenseId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${adminToken}` },
      }),
      env,
      makeCtx(),
      { firestore: adapter, nowMsFn: nowFn }
    );
    assert.equal(unactDelRes.status, 409);
    assert.equal(((await unactDelRes.json()) as any).code, 'LICENSE_NOT_REVOKED');

    // DELETE on active license -> 409 LICENSE_NOT_REVOKED
    const activeDelRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/admin/licenses/${userBPurchase.licenseId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${adminToken}` },
      }),
      env,
      makeCtx(),
      { firestore: adapter, nowMsFn: nowFn }
    );
    assert.equal(activeDelRes.status, 409);
    assert.equal(((await activeDelRes.json()) as any).code, 'LICENSE_NOT_REVOKED');

    // DELETE on missing license -> 404 LICENSE_NOT_FOUND
    const missingDelRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/admin/licenses/lic_does_not_exist_999`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${adminToken}` },
      }),
      env,
      makeCtx(),
      { firestore: adapter, nowMsFn: nowFn }
    );
    assert.equal(missingDelRes.status, 404);
    assert.equal(((await missingDelRes.json()) as any).code, 'LICENSE_NOT_FOUND');

    // Snapshot financial record counts before revocation & deletion
    const ordersCountBefore = getCol('payment_orders').size;
    const claimsCountBefore = getCol('payment_claims').size;
    const eventsCountBefore = getCol('payment_webhook_events').size;
    const locksCountBefore = getCol('payment_user_locks').size;

    // Revoke ONLY User A's license
    const revokeRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/admin/licenses/${userAPurchase.licenseId}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ action: 'revoke', reason: 'Admin test revocation' }),
      }),
      env,
      makeCtx(),
      { firestore: adapter, nowMsFn: nowFn }
    );
    assert.equal(revokeRes.status, 200);
    assert.equal(((await revokeRes.json()) as any).license.status, 'revoked');

    // Admin DELETE revoked license succeeds -> 200
    const delOkRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/admin/licenses/${userAPurchase.licenseId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${adminToken}` },
      }),
      env,
      makeCtx(),
      { firestore: adapter, nowMsFn: nowFn }
    );
    assert.equal(delOkRes.status, 200);
    const delOkJson = (await delOkRes.json()) as any;
    assert.equal(delOkJson.success, true);
    assert.equal(delOkJson.deletedLicenseId, userAPurchase.licenseId);

    // Deleted license is gone from licenses collection and User A's Account Dashboard immediately
    assert.equal(getCol('licenses').has(userAPurchase.licenseId), false);
    const dashAAfter = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/account/dashboard`, {
        method: 'GET',
        headers: { Cookie: cookieA },
      }),
      env,
      makeCtx(),
      { firestore: adapter, nowMsFn: nowFn }
    );
    assert.equal(dashAAfter.status, 200);
    const dashAJson = (await dashAAfter.json()) as any;
    assert.equal(dashAJson.licenseSummary.hasLicense, false);
    assert.equal(dashAJson.licenseSummary.license, null);

    // User B's active license is completely untouched
    assert.equal(getCol('licenses').has(userBPurchase.licenseId), true);
    assert.equal(getCol('licenses').get(userBPurchase.licenseId)?.status, 'active');
    const dashBAfter = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/account/dashboard`, {
        method: 'GET',
        headers: { Cookie: cookieB },
      }),
      env,
      makeCtx(),
      { firestore: adapter, nowMsFn: nowFn }
    );
    assert.equal(((await dashBAfter.json()) as any).licenseSummary.hasLicense, true);

    // Financial audit records are ALL preserved (never deleted)
    assert.equal(getCol('payment_orders').size, ordersCountBefore);
    assert.equal(getCol('payment_claims').size, claimsCountBefore);
    assert.equal(getCol('payment_webhook_events').size, eventsCountBefore);
    assert.equal(getCol('payment_user_locks').size, locksCountBefore);
    assert.equal(getCol('payment_orders').get(userAPurchase.orderId)?.status, 'FULFILLED');
    assert.equal(
      getCol('payment_user_locks').get('google_sub_del_user_a')?.licenseDeletedAfterRevocation,
      true
    );
    assert.equal(
      getCol('payment_user_locks').get('google_sub_del_user_a')?.licenseId,
      userAPurchase.licenseId
    );
    assert.equal(
      getCol('payment_user_locks').get('google_sub_del_user_b')?.licenseDeletedAfterRevocation,
      undefined
    );
  });

  // 18. Repurchase eligibility after revoked (not deleted) and revoked+deleted cycles, while preserving replay & active-ownership blocks
  await check('Customer can repurchase after revoked and revoked+deleted licenses (including 2nd cycle), while old cf_payment_id replay and active ownership stay blocked', async () => {
    const { adapter, collections, getCol } = createStrictMockFirestoreAdapter();
    const env = makeBaseEnv();
    const adminToken = await createAdminToken(
      { email: 'riyajulansari113b@gmail.com', name: 'MD Riyajul Ansari', role: 'admin' },
      env,
      nowMs
    );
    const userSub = 'google_sub_repurchase_1';
    const cookie = await seedUserSession({
      collections,
      userSub,
      email: 'repurchase@example.com',
      name: 'Repurchase Customer',
      nowMs,
    });

    let cfSeq = 0;
    const mockFetch: FetchLike = async (_input, init) => {
      cfSeq += 1;
      const body = JSON.parse(String(init?.body || '{}'));
      return new Response(
        JSON.stringify({
          order_id: body.order_id,
          cf_order_id: `cf_ord_rep_${cfSeq}`,
          order_amount: 299,
          order_currency: 'INR',
          order_status: 'ACTIVE',
          payment_session_id: `session_rep_${cfSeq}`,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const createOrder = async () =>
      handleWorkerApiRequest(
        new Request(`${SITE_ORIGIN}/api/payments/cashfree/orders`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: SITE_ORIGIN,
            Cookie: cookie,
          },
          body: JSON.stringify({ customerPhone: '+91 98765 54321' }),
        }),
        env,
        makeCtx(),
        { firestore: adapter, fetchFn: mockFetch, nowMsFn: nowFn }
      );

    const sendWebhook = async (orderId: string, cfPaymentId: string) => {
      const rawBody = buildWebhookPayload({ orderId, cfPaymentId });
      const ts = String(nowMs);
      const sig = nodeSignCashfreeWebhook(ts, rawBody, TEST_CF_SECRET_KEY);
      return handleWorkerApiRequest(
        new Request(`${SITE_ORIGIN}/api/payments/cashfree/webhook`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-webhook-timestamp': ts,
            'x-webhook-signature': sig,
          },
          body: rawBody,
        }),
        env,
        makeCtx(),
        { firestore: adapter, nowMsFn: nowFn }
      );
    };

    const getDashboardLicenseId = async (): Promise<string | null> => {
      const res = await handleWorkerApiRequest(
        new Request(`${SITE_ORIGIN}/api/account/dashboard`, {
          method: 'GET',
          headers: { Cookie: cookie },
        }),
        env,
        makeCtx(),
        { firestore: adapter, nowMsFn: nowFn }
      );
      assert.equal(res.status, 200);
      const json = (await res.json()) as any;
      return json.licenseSummary.hasLicense ? (json.licenseSummary.license.id as string) : null;
    };

    // Purchase #1 -> fulfilled License #1
    const o1Res = await createOrder();
    assert.equal(o1Res.status, 201);
    const o1Id = ((await o1Res.json()) as any).order.orderId as string;
    const w1Res = await sendWebhook(o1Id, 'pay_rep_cycle_1');
    assert.equal(w1Res.status, 200);
    assert.equal(((await w1Res.json()) as any).licenseIssued, true);
    const lic1Id = await getDashboardLicenseId();
    assert.ok(lic1Id);

    // Blocked while License #1 is unactivated
    const blocked1 = await createOrder();
    assert.equal(blocked1.status, 409);

    // Revoke License #1 (WITHOUT deleting it)
    const rev1 = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/admin/licenses/${lic1Id}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ action: 'revoke', reason: 'Cycle 1 revoke' }),
      }),
      env,
      makeCtx(),
      { firestore: adapter, nowMsFn: nowFn }
    );
    assert.equal(rev1.status, 200);

    // Repurchase #2 succeeds even when revoked License #1 still exists
    const o2Res = await createOrder();
    assert.equal(o2Res.status, 201);
    const o2Id = ((await o2Res.json()) as any).order.orderId as string;
    const w2Res = await sendWebhook(o2Id, 'pay_rep_cycle_2');
    assert.equal(w2Res.status, 200);
    assert.equal(((await w2Res.json()) as any).licenseIssued, true);
    const lic2Id = await getDashboardLicenseId();
    assert.ok(lic2Id);
    assert.notEqual(lic2Id, lic1Id);
    assert.equal(getCol('payment_user_locks').get(userSub)?.licenseId, lic2Id);

    // Blocked while License #2 is unactivated
    const blocked2 = await createOrder();
    assert.equal(blocked2.status, 409);

    // Revoke AND admin-delete License #2
    const rev2 = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/admin/licenses/${lic2Id}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ action: 'revoke', reason: 'Cycle 2 revoke' }),
      }),
      env,
      makeCtx(),
      { firestore: adapter, nowMsFn: nowFn }
    );
    assert.equal(rev2.status, 200);

    const del2 = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/admin/licenses/${lic2Id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${adminToken}` },
      }),
      env,
      makeCtx(),
      { firestore: adapter, nowMsFn: nowFn }
    );
    assert.equal(del2.status, 200);
    assert.equal(await getDashboardLicenseId(), null);
    assert.equal(getCol('licenses').has(lic2Id), false);
    assert.equal(getCol('licenses').get(lic1Id)?.status, 'revoked');

    // Repurchase #3 succeeds after 2nd consecutive revoke+delete cycle
    const o3Res = await createOrder();
    assert.equal(o3Res.status, 201);
    const o3Id = ((await o3Res.json()) as any).order.orderId as string;

    // Replay of old cf_payment_id ("pay_rep_cycle_1") MUST still be rejected (duplicate_payment)
    const replayRes = await sendWebhook(o3Id, 'pay_rep_cycle_1');
    assert.equal(replayRes.status, 200);
    const replayJson = (await replayRes.json()) as any;
    assert.equal(replayJson.licenseIssued, false);
    assert.equal(replayJson.status, 'duplicate_payment');
    assert.equal(replayJson.duplicate, true);
    assert.equal(await getDashboardLicenseId(), null);

    // Fresh payment ID fulfills License #3 on a new order #4
    const o4Res = await createOrder();
    assert.equal(o4Res.status, 201);
    const o4Id = ((await o4Res.json()) as any).order.orderId as string;
    const w4Res = await sendWebhook(o4Id, 'pay_rep_cycle_3');
    assert.equal(w4Res.status, 200);
    assert.equal(((await w4Res.json()) as any).licenseIssued, true);
    const lic3Id = await getDashboardLicenseId();
    assert.ok(lic3Id);
    assert.notEqual(lic3Id, lic1Id);
    assert.notEqual(lic3Id, lic2Id);
    assert.equal(getCol('payment_user_locks').get(userSub)?.licenseId, lic3Id);
    assert.equal(
      getCol('payment_user_locks').get(userSub)?.licenseDeletedAfterRevocation,
      undefined
    );

    // Blocked while License #3 is active/unactivated
    const blocked3 = await createOrder();
    assert.equal(blocked3.status, 409);

    // Historical financial records are ALL preserved
    assert.equal(getCol('payment_orders').has(o1Id), true);
    assert.equal(getCol('payment_orders').has(o2Id), true);
    assert.equal(getCol('payment_orders').has(o3Id), true);
    assert.equal(getCol('payment_orders').has(o4Id), true);
    assert.equal(getCol('payment_claims').size, 3);
    assert.equal(getCol('payment_webhook_events').size, 3);
  });

  // 19. Production-only enforcement: rejects historical sandbox orders on verify and webhook with 409 ENVIRONMENT_MISMATCH
  await check('Legacy sandbox orders are strictly rejected on production verify and webhook (409 ENVIRONMENT_MISMATCH) while valid production orders fulfill', async () => {
    const PROD_CLIENT_ID = 'PROD_CF_APP_ID_555666';
    const PROD_SECRET = 'cfsk_ma_prod_secret_key_for_unit_tests_only_123456';
    const SANDBOX_TEST_SECRET = 'cfsk_ma_test_legacy_sandbox_secret_123456';
    const prodEnv = makeBaseEnv({
      CASHFREE_ENV: 'production',
      CASHFREE_CLIENT_ID: PROD_CLIENT_ID,
      CASHFREE_SECRET_KEY: PROD_SECRET,
    });

    const { adapter, collections, getCol } = createStrictMockFirestoreAdapter();
    const cookie = await seedUserSession({
      collections,
      userSub: 'google_sub_prod_flow_1',
      email: 'prodflow@example.com',
      name: 'Prod Flow User',
      nowMs,
    });

    // Seed a legacy sandbox order directly in Firestore to prove production Worker refuses it
    const legacySandboxOrderId = 'zoya_ord_legacy_sbx_1';
    getCol('payment_orders').set(legacySandboxOrderId, {
      orderId: legacySandboxOrderId,
      cfOrderId: 'cf_sbx_legacy_1',
      paymentSessionId: 'session_legacy_sbx',
      environment: 'sandbox',
      amount: 299,
      currency: 'INR',
      status: 'PENDING',
      userSub: 'google_sub_prod_flow_1',
      customerEmail: 'prodflow@example.com',
      customerName: 'Prod Flow User',
      customerPhoneLast4: '3210',
      licenseId: null,
      maskedKey: null,
      cfPaymentId: null,
      fulfilledAt: null,
      fulfilledBy: null,
      failureReason: null,
      mismatchDetails: null,
      createdAt: new Date(nowMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + 1800_000).toISOString(),
    });

    // Legacy sandbox order queried under production config -> 409 ENVIRONMENT_MISMATCH
    const crossVerifyRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/payments/cashfree/verify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: SITE_ORIGIN,
          Cookie: cookie,
        },
        body: JSON.stringify({ orderId: legacySandboxOrderId }),
      }),
      prodEnv,
      makeCtx(),
      { firestore: adapter, nowMsFn: nowFn }
    );
    assert.equal(crossVerifyRes.status, 409);
    assert.equal(((await crossVerifyRes.json()) as any).code, 'ENVIRONMENT_MISMATCH');

    // Legacy sandbox order hit with webhook under production config -> 409 ENVIRONMENT_MISMATCH (no license issued)
    const legacyWhBody = buildWebhookPayload({
      orderId: legacySandboxOrderId,
      cfPaymentId: 'pay_legacy_sbx_1',
    });
    const ts = String(nowMs);
    const prodSigForLegacy = nodeSignCashfreeWebhook(ts, legacyWhBody, PROD_SECRET);
    const crossWhRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/payments/cashfree/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-webhook-timestamp': ts,
          'x-webhook-signature': prodSigForLegacy,
        },
        body: legacyWhBody,
      }),
      prodEnv,
      makeCtx(),
      { firestore: adapter, nowMsFn: nowFn }
    );
    assert.equal(crossWhRes.status, 409);
    assert.equal(((await crossWhRes.json()) as any).code, 'ENVIRONMENT_MISMATCH');
    assert.equal(getCol('licenses').size, 0);

    // Valid production order creation hits api.cashfree.com/pg/orders
    const calledUrls: string[] = [];
    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      calledUrls.push(url);
      if (init?.method === 'POST' && url.endsWith('/orders')) {
        const body = JSON.parse(String(init.body || '{}'));
        return new Response(
          JSON.stringify({
            order_id: body.order_id,
            cf_order_id: 'cf_prod_ord_1',
            order_amount: 299,
            order_currency: 'INR',
            order_status: 'ACTIVE',
            payment_session_id: 'session_prod_abc',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected URL ${url}`);
    };

    const createRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/payments/cashfree/orders`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: SITE_ORIGIN,
          Cookie: cookie,
        },
        body: JSON.stringify({ customerPhone: '9876543210' }),
      }),
      prodEnv,
      makeCtx(),
      { firestore: adapter, fetchFn: mockFetch, nowMsFn: nowFn }
    );
    assert.equal(createRes.status, 201);
    assert.deepEqual(calledUrls, ['https://api.cashfree.com/pg/orders']);
    const prodOrder = ((await createRes.json()) as any).order;
    assert.equal(prodOrder.environment, 'production');
    assert.equal(JSON.stringify(prodOrder).includes(PROD_SECRET), false);

    // Webhook signed with sandbox secret against production Worker -> 401 INVALID_WEBHOOK_SIGNATURE
    const prodWhBody = buildWebhookPayload({
      orderId: prodOrder.orderId,
      cfPaymentId: 'pay_cross_env_1',
    });
    const sandboxSig = nodeSignCashfreeWebhook(ts, prodWhBody, SANDBOX_TEST_SECRET);
    const badProdWhRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/payments/cashfree/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-webhook-timestamp': ts,
          'x-webhook-signature': sandboxSig,
        },
        body: prodWhBody,
      }),
      prodEnv,
      makeCtx(),
      { firestore: adapter, nowMsFn: nowFn }
    );
    assert.equal(badProdWhRes.status, 401);

    // Valid production-signed webhook fulfills license and persists environment='production' everywhere
    const prodSig = nodeSignCashfreeWebhook(ts, prodWhBody, PROD_SECRET);
    const okProdWhRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/payments/cashfree/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-webhook-timestamp': ts,
          'x-webhook-signature': prodSig,
        },
        body: prodWhBody,
      }),
      prodEnv,
      makeCtx(),
      { firestore: adapter, nowMsFn: nowFn }
    );
    assert.equal(okProdWhRes.status, 200);
    assert.equal(((await okProdWhRes.json()) as any).licenseIssued, true);
    assert.equal(getCol('payment_orders').get(prodOrder.orderId)?.environment, 'production');
    assert.equal(getCol('payment_claims').get('pay_cross_env_1')?.environment, 'production');
    assert.equal(
      getCol('payment_user_locks').get('google_sub_prod_flow_1')?.environment,
      'production'
    );
    const [whEvent] = Array.from(getCol('payment_webhook_events').values());
    assert.equal(whEvent?.environment, 'production');
  });

  // 20. Health endpoint reports generic cashfreePayments & cashfreeEnvironment without leaking secrets
  await check('Health endpoint reports generic cashfreePayments and cashfreeEnvironment with zero secret leakage', async () => {
    const prodEnv = makeBaseEnv({
      CASHFREE_ENV: 'production',
      CASHFREE_CLIENT_ID: 'PROD_CF_APP_ID_777',
      CASHFREE_SECRET_KEY: 'cfsk_ma_prod_secret_do_not_leak_777',
    });
    const prodHealthRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/health`, { method: 'GET' }),
      prodEnv,
      makeCtx(),
      { firestore: null, nowMsFn: nowFn }
    );
    assert.equal(prodHealthRes.status, 200);
    const prodHealthText = await prodHealthRes.text();
    assert.equal(prodHealthText.includes('cfsk_ma_prod_secret_do_not_leak_777'), false);
    assert.equal(prodHealthText.includes('PROD_CF_APP_ID_777'), false);
    const prodHealth = JSON.parse(prodHealthText);
    assert.equal(prodHealth.capabilities.cashfreePayments, true);
    assert.equal(prodHealth.capabilities.cashfreeEnvironment, 'production');
    assert.equal('cashfreeSandboxPayments' in prodHealth.capabilities, false);

    // Missing credentials reports cashfreePayments: false
    const unconfHealthRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/health`, { method: 'GET' }),
      makeBaseEnv({ CASHFREE_ENV: 'production', CASHFREE_SECRET_KEY: '' }),
      makeCtx(),
      { firestore: null, nowMsFn: nowFn }
    );
    const unconfHealth = (await unconfHealthRes.json()) as any;
    assert.equal(unconfHealth.capabilities.cashfreePayments, false);
    assert.equal(unconfHealth.capabilities.cashfreeEnvironment, 'production');
    // Sandbox CASHFREE_ENV reports cashfreePayments: false and cashfreeEnvironment: 'unconfigured'
    const sbxHealthRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/health`, { method: 'GET' }),
      makeBaseEnv({ CASHFREE_ENV: 'sandbox' }),
      makeCtx(),
      { firestore: null, nowMsFn: nowFn }
    );
    const sbxHealth = (await sbxHealthRes.json()) as any;
    assert.equal(sbxHealth.capabilities.cashfreePayments, false);
    assert.equal(sbxHealth.capabilities.cashfreeEnvironment, 'unconfigured');
  });

  // 21. Refund, chargeback/dispute, FAILED, and USER_DROPPED webhooks record audit history and flag admin review
  await check('Webhook handles FAILED, USER_DROPPED, REFUND, and CHARGEBACK events with persistent recording, admin review flags, and replay protection', async () => {
    const { adapter, collections, getCol } = createStrictMockFirestoreAdapter();
    const env = makeBaseEnv({ CASHFREE_ENV: 'production' });
    const cookie = await seedUserSession({
      collections,
      userSub: 'google_sub_refund_1',
      email: 'refund@example.com',
      name: 'Refund Customer',
      nowMs,
    });

    const mockFetch: FetchLike = async (_input, init) => {
      const body = JSON.parse(String(init?.body || '{}'));
      return new Response(
        JSON.stringify({
          order_id: body.order_id,
          cf_order_id: 'cf_ord_ref_1',
          order_amount: 299,
          order_currency: 'INR',
          order_status: 'ACTIVE',
          payment_session_id: 'session_ref_1',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const createOrder = async () => {
      const res = await handleWorkerApiRequest(
        new Request(`${SITE_ORIGIN}/api/payments/cashfree/orders`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: SITE_ORIGIN,
            Cookie: cookie,
          },
          body: JSON.stringify({ customerPhone: '9876543210' }),
        }),
        env,
        makeCtx(),
        { firestore: adapter, fetchFn: mockFetch, nowMsFn: nowFn }
      );
      assert.equal(res.status, 201);
      return ((await res.json()) as any).order.orderId as string;
    };

    const sendSigned = async (bodyObj: Record<string, unknown>, secret = TEST_CF_SECRET_KEY) => {
      const raw = JSON.stringify(bodyObj);
      const ts = String(nowMs);
      const sig = nodeSignCashfreeWebhook(ts, raw, secret);
      return handleWorkerApiRequest(
        new Request(`${SITE_ORIGIN}/api/payments/cashfree/webhook`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-webhook-timestamp': ts,
            'x-webhook-signature': sig,
          },
          body: raw,
        }),
        env,
        makeCtx(),
        { firestore: adapter, nowMsFn: nowFn }
      );
    };

    // USER_DROPPED marks PENDING order FAILED
    const droppedOrderId = await createOrder();
    const dropRes = await sendSigned({
      type: 'PAYMENT_USER_DROPPED_WEBHOOK',
      data: {
        order: { order_id: droppedOrderId },
        payment: { cf_payment_id: 'pay_drop_1', payment_message: 'User dropped checkout' },
      },
    });
    assert.equal(dropRes.status, 200);
    assert.equal(getCol('payment_orders').get(droppedOrderId)?.status, 'FAILED');
    assert.equal(getCol('licenses').size, 0);

    // Fulfill a valid order so we can test REFUND and DISPUTE/CHARGEBACK against a real license
    const orderId = await createOrder();
    const fulfillRes = await sendSigned(
      JSON.parse(buildWebhookPayload({ orderId, cfPaymentId: 'pay_ref_ok_1' }))
    );
    assert.equal(fulfillRes.status, 200);
    const licenseId = getCol('payment_orders').get(orderId)?.licenseId as string;
    assert.ok(licenseId);

    // PENDING refund records event and flags admin review WITHOUT overwriting FULFILLED status
    const pendingRefRes = await sendSigned({
      type: 'REFUND_STATUS_WEBHOOK',
      data: {
        refund: {
          order_id: orderId,
          cf_payment_id: 'pay_ref_ok_1',
          cf_refund_id: 'cf_refund_1',
          refund_status: 'PENDING',
          refund_amount: 299,
        },
      },
    });
    assert.equal(pendingRefRes.status, 200);
    const pendingRefJson = (await pendingRefRes.json()) as any;
    assert.equal(pendingRefJson.reviewRequired, true);
    assert.equal(pendingRefJson.adminReviewFlagged, true);
    assert.equal(pendingRefJson.status, 'REFUND_REVIEW_REQUIRED');
    assert.equal(getCol('payment_orders').get(orderId)?.status, 'FULFILLED');
    assert.equal(getCol('payment_orders').get(orderId)?.reviewRequired, true);
    assert.equal(getCol('licenses').get(licenseId)?.paymentReviewRequired, true);

    // Duplicate replay of same PENDING refund event is idempotent
    const replayRefRes = await sendSigned({
      type: 'REFUND_STATUS_WEBHOOK',
      data: {
        refund: {
          order_id: orderId,
          cf_payment_id: 'pay_ref_ok_1',
          cf_refund_id: 'cf_refund_1',
          refund_status: 'PENDING',
          refund_amount: 299,
        },
      },
    });
    assert.equal(replayRefRes.status, 200);
    assert.equal(((await replayRefRes.json()) as any).duplicate, true);

    // SUCCESS refund transitions order to REFUNDED, preserves license record + appends audit log
    const okRefRes = await sendSigned({
      type: 'REFUND_STATUS_WEBHOOK',
      data: {
        refund: {
          order_id: orderId,
          cf_payment_id: 'pay_ref_ok_1',
          cf_refund_id: 'cf_refund_1',
          refund_status: 'SUCCESS',
          refund_amount: 299,
        },
      },
    });
    assert.equal(okRefRes.status, 200);
    assert.equal(((await okRefRes.json()) as any).status, 'REFUND_RECORDED');
    assert.equal(getCol('payment_orders').get(orderId)?.status, 'REFUNDED');
    assert.equal(getCol('payment_orders').get(orderId)?.lastRefundStatus, 'SUCCESS');
    assert.equal(getCol('licenses').has(licenseId), true);
    const licAfterRefund = getCol('licenses').get(licenseId);
    assert.ok(
      licAfterRefund?.auditLog?.some((e: any) => e.action === 'refund_review')
    );

    // DISPUTE / CHARGEBACK event recorded with chargeback_review audit entry
    const disputeRes = await sendSigned({
      type: 'DISPUTE_CREATED_WEBHOOK',
      data: {
        dispute: {
          order_id: orderId,
          cf_payment_id: 'pay_ref_ok_1',
          dispute_id: 'cf_disp_1',
          dispute_status: 'OPEN',
          dispute_amount: 299,
        },
      },
    });
    assert.equal(disputeRes.status, 200);
    assert.equal(((await disputeRes.json()) as any).status, 'DISPUTE_REVIEW_REQUIRED');
    const licAfterDispute = getCol('licenses').get(licenseId);
    assert.ok(
      licAfterDispute?.auditLog?.some((e: any) => e.action === 'chargeback_review')
    );
  });

  // 22. Production-only Worker blocks non-production ZOYA_ENVIRONMENT even with legacy sandbox flags
  await check('Production-only Worker blocks non-production ZOYA_ENVIRONMENT and refuses non-production Firestore credentials', async () => {
    const fakeKey = '-----BEGIN PRIVATE KEY-----\\nMOCK\\n-----END PRIVATE KEY-----';
    const sandboxWorkerEnv = makeBaseEnv({
      ZOYA_ENVIRONMENT: 'sandbox',
      FIREBASE_PROJECT_ID: 'zoya-sandbox',
      FIRESTORE_DATABASE_ID: 'zoya-sandbox',
      FIREBASE_CLIENT_EMAIL: 'svc@zoya-sandbox.iam.gserviceaccount.com',
      FIREBASE_PRIVATE_KEY: fakeKey,
    });
    assert.equal(resolveWorkerServiceAccountCredentials(sandboxWorkerEnv), null);

    const blockedRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/health`, { method: 'GET' }),
      sandboxWorkerEnv,
      makeCtx(),
      { firestore: null, nowMsFn: nowFn }
    );
    assert.equal(blockedRes.status, 503);
    const blockedJson = (await blockedRes.json()) as any;
    assert.equal(blockedJson.code, 'NON_PRODUCTION_ENVIRONMENT_BLOCKED');

    // Even if a caller passes legacy ALLOW_ISOLATED_SANDBOX_WORKER=true, Worker remains strictly blocked
    const forcedEnv = {
      ...sandboxWorkerEnv,
      ALLOW_ISOLATED_SANDBOX_WORKER: 'true',
    } as WorkerEnv;
    assert.equal(resolveWorkerServiceAccountCredentials(forcedEnv), null);
    const forcedBlockedRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/health`, { method: 'GET' }),
      forcedEnv,
      makeCtx(),
      { firestore: null, nowMsFn: nowFn }
    );
    assert.equal(forcedBlockedRes.status, 503);
    assert.equal(((await forcedBlockedRes.json()) as any).code, 'NON_PRODUCTION_ENVIRONMENT_BLOCKED');
  });

  // 23. Cashfree API 2025-01-01 dispute payload structure (data.order_details) + lifecycle + missing/malformed identifiers
  await check('Dispute webhooks (2025-01-01) read data.order_details, preserve review flags/audit without revoking, and handle missing/malformed IDs safely', async () => {
    const { adapter, collections, getCol } = createStrictMockFirestoreAdapter();
    const env = makeBaseEnv();
    const cookie = await seedUserSession({
      collections,
      userSub: 'google_sub_dispute_2025',
      email: 'dispute2025@example.com',
      name: 'Dispute Tester',
      nowMs,
    });

    const mockFetch: FetchLike = async (_url, init) => {
      const reqBody = JSON.parse(String(init?.body || '{}'));
      return new Response(
        JSON.stringify({
          order_id: reqBody.order_id,
          cf_order_id: 'cf_ord_disp_2025',
          order_amount: 299,
          order_currency: 'INR',
          payment_session_id: 'session_disp_2025',
          order_status: 'ACTIVE',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const orderRes = await handleWorkerApiRequest(
      new Request(`${SITE_ORIGIN}/api/payments/cashfree/orders`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: SITE_ORIGIN,
          Cookie: cookie,
        },
        body: JSON.stringify({ customerPhone: '9876543210' }),
      }),
      env,
      makeCtx(),
      { firestore: adapter, fetchFn: mockFetch, nowMsFn: nowFn }
    );
    assert.equal(orderRes.status, 201);
    const orderId = ((await orderRes.json()) as any).order.orderId as string;

    const sendSigned = async (bodyObj: Record<string, unknown>) => {
      const raw = JSON.stringify(bodyObj);
      const ts = String(nowMs);
      const sig = nodeSignCashfreeWebhook(ts, raw, TEST_CF_SECRET_KEY);
      return handleWorkerApiRequest(
        new Request(`${SITE_ORIGIN}/api/payments/cashfree/webhook`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-webhook-timestamp': ts,
            'x-webhook-signature': sig,
            'x-webhook-version': '2025-01-01',
          },
          body: raw,
        }),
        env,
        makeCtx(),
        { firestore: adapter, nowMsFn: nowFn }
      );
    };

    // Fulfill order with numeric-style Cashfree payment ID matching 2025-01-01 docs
    const numericPaymentId = 885473311;
    const fulfillRes = await sendSigned(
      JSON.parse(buildWebhookPayload({ orderId, cfPaymentId: String(numericPaymentId) }))
    );
    assert.equal(fulfillRes.status, 200);
    const licenseId = getCol('payment_orders').get(orderId)?.licenseId as string;
    assert.ok(licenseId);
    assert.equal(getCol('licenses').get(licenseId)?.status, 'unactivated');

    // DISPUTE_CREATED using documented Cashfree 2025-01-01 structure (order_id & numeric cf_payment_id in data.order_details)
    const disputeCreatedPayload = {
      type: 'DISPUTE_CREATED',
      event_time: '2026-12-31T18:00:00+05:30',
      data: {
        dispute: {
          dispute_id: '433475258',
          dispute_type: 'DISPUTE',
          reason_code: '1402',
          reason_description: 'Duplicate Processing',
          dispute_amount: 299,
          dispute_status: 'DISPUTE_CREATED',
          dispute_amount_currency: 'INR',
        },
        order_details: {
          order_id: orderId,
          order_amount: 299,
          order_currency: 'INR',
          cf_payment_id: numericPaymentId,
          payment_amount: 299,
          payment_currency: 'INR',
        },
        customer_details: {
          customer_name: 'Dispute Tester',
          customer_id: 'cust_disp_2025',
          customer_email: 'dispute2025@example.com',
          customer_phone: '9876543210',
        },
      },
    };

    const createdRes = await sendSigned(disputeCreatedPayload);
    assert.equal(createdRes.status, 200);
    const createdJson = (await createdRes.json()) as any;
    assert.equal(createdJson.status, 'DISPUTE_REVIEW_REQUIRED');
    assert.equal(createdJson.orderId, orderId);
    assert.equal(createdJson.adminReviewFlagged, true);
    assert.equal(createdJson.licenseIssued, false);

    assert.equal(getCol('payment_orders').get(orderId)?.status, 'FULFILLED');
    assert.equal(getCol('payment_orders').get(orderId)?.reviewRequired, true);
    assert.equal(getCol('payment_orders').get(orderId)?.disputeStatus, 'DISPUTE_CREATED');
    assert.equal(getCol('licenses').get(licenseId)?.status, 'unactivated');
    assert.equal(getCol('licenses').get(licenseId)?.paymentReviewRequired, true);
    assert.match(String(getCol('licenses').get(licenseId)?.paymentReviewReason || ''), /DISPUTE_CREATED/);
    assert.ok(getCol('licenses').get(licenseId)?.paymentReviewAt);

    // Webhook event doc captures orderId, stringified cfPaymentId, and linked licenseId
    const webhookEventsAfterCreated = Array.from(getCol('payment_webhook_events').values());
    const createdEventDoc = webhookEventsAfterCreated.find((e) => e.eventType === 'DISPUTE_CREATED');
    assert.ok(createdEventDoc);
    assert.equal(createdEventDoc.orderId, orderId);
    assert.equal(createdEventDoc.cfPaymentId, String(numericPaymentId));
    assert.equal(createdEventDoc.cfRefundId, '433475258');
    assert.equal(createdEventDoc.licenseId, licenseId);

    // Replay of DISPUTE_CREATED is idempotent
    const replayRes = await sendSigned(disputeCreatedPayload);
    assert.equal(replayRes.status, 200);
    assert.equal(((await replayRes.json()) as any).duplicate, true);
    const auditCountAfterReplay = getCol('licenses').get(licenseId)?.auditLog?.length || 0;

    // DISPUTE_UPDATED using documented Cashfree 2025-01-01 structure
    const updatedRes = await sendSigned({
      ...disputeCreatedPayload,
      type: 'DISPUTE_UPDATED',
      data: {
        ...disputeCreatedPayload.data,
        dispute: {
          ...disputeCreatedPayload.data.dispute,
          dispute_status: 'DISPUTE_UNDER_REVIEW',
        },
      },
    });
    assert.equal(updatedRes.status, 200);
    const updatedJson = (await updatedRes.json()) as any;
    assert.equal(updatedJson.orderId, orderId);
    assert.equal(updatedJson.adminReviewFlagged, true);
    assert.equal(getCol('payment_orders').get(orderId)?.disputeStatus, 'DISPUTE_UNDER_REVIEW');
    assert.equal(getCol('licenses').get(licenseId)?.status, 'unactivated');
    assert.equal(getCol('licenses').get(licenseId)?.paymentReviewRequired, true);
    assert.equal((getCol('licenses').get(licenseId)?.auditLog?.length || 0), auditCountAfterReplay + 1);

    // DISPUTE_CLOSED using documented Cashfree 2025-01-01 structure
    const closedRes = await sendSigned({
      ...disputeCreatedPayload,
      type: 'DISPUTE_CLOSED',
      data: {
        ...disputeCreatedPayload.data,
        dispute: {
          ...disputeCreatedPayload.data.dispute,
          dispute_status: 'DISPUTE_CLOSED',
        },
      },
    });
    assert.equal(closedRes.status, 200);
    const closedJson = (await closedRes.json()) as any;
    assert.equal(closedJson.orderId, orderId);
    assert.equal(closedJson.adminReviewFlagged, true);
    assert.equal(getCol('payment_orders').get(orderId)?.disputeStatus, 'DISPUTE_CLOSED');
    assert.equal(getCol('licenses').get(licenseId)?.status, 'unactivated');
    assert.equal(getCol('licenses').get(licenseId)?.paymentReviewRequired, true);
    const chargebackEntries = (getCol('licenses').get(licenseId)?.auditLog || []).filter(
      (e: any) => e.action === 'chargeback_review'
    );
    assert.equal(chargebackEntries.length, 3);

    // Missing order_details & missing IDs are handled safely without modifying the linked order/license
    const auditBeforeBad = getCol('licenses').get(licenseId)?.auditLog?.length || 0;
    const missingIdsRes = await sendSigned({
      type: 'DISPUTE_CREATED',
      data: {
        dispute: {
          dispute_id: 'disp_missing_order',
          dispute_status: 'DISPUTE_CREATED',
          dispute_amount: 299,
        },
      },
    });
    assert.equal(missingIdsRes.status, 200);
    const missingIdsJson = (await missingIdsRes.json()) as any;
    assert.equal(missingIdsJson.orderId, null);
    assert.equal(missingIdsJson.adminReviewFlagged, false);
    assert.equal(getCol('licenses').get(licenseId)?.auditLog?.length || 0, auditBeforeBad);

    // Malformed order_id, cf_payment_id, and dispute_id fail safely without touching orders or crashing
    const malformedRes = await sendSigned({
      type: 'DISPUTE_CREATED',
      data: {
        dispute: {
          dispute_id: { bad: true },
          dispute_status: 'DISPUTE_CREATED',
          dispute_amount: 'not-a-number',
        },
        order_details: {
          order_id: '../invalid order id!!',
          cf_payment_id: 'bad id!@#',
        },
      },
    });
    assert.equal(malformedRes.status, 200);
    const malformedJson = (await malformedRes.json()) as any;
    assert.equal(malformedJson.orderId, null);
    assert.equal(malformedJson.adminReviewFlagged, false);
    assert.equal(getCol('licenses').get(licenseId)?.auditLog?.length || 0, auditBeforeBad);

    const malformedEventDoc = Array.from(getCol('payment_webhook_events').values()).find(
      (e) => e.orderId === null && e.cfPaymentId === null && e.cfRefundId === null
    );
    assert.ok(malformedEventDoc, 'Malformed dispute webhook should be safely recorded with null identifiers');

    // Non-object order_details (array / null) does not crash or misroute
    const arrayOrderDetailsRes = await sendSigned({
      type: 'DISPUTE_UPDATED',
      data: {
        dispute: {
          dispute_id: 'disp_array_case',
          dispute_status: 'DISPUTE_UNDER_REVIEW',
        },
        order_details: ['not', 'an', 'object'],
      },
    });
    assert.equal(arrayOrderDetailsRes.status, 200);
    const arrayOrderDetailsJson = (await arrayOrderDetailsRes.json()) as any;
    assert.equal(arrayOrderDetailsJson.orderId, null);
    assert.equal(arrayOrderDetailsJson.adminReviewFlagged, false);
  });

  console.log(`\nALL ${passed} CASHFREE PAYMENT TESTS PASSED.`);
}

runTests().catch((err) => {
  console.error('TEST FAILURE:', err);
  process.exit(1);
});
