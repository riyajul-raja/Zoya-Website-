import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as nodeEntitlement from '../server/entitlementSigning';
import * as nodeLicenses from '../server/licenses';
import { createAdminToken } from '../server/worker/admin/auth';
import { hashSessionId, signSessionCookieValue } from '../server/worker/auth/crypto';
import { USER_SESSION_COOKIE_NAME, resolveWorkerRequestOrigin } from '../server/worker/auth/userAuth';
import type { WorkerFirestoreAdapter } from '../server/worker/firestore/adapter';
import {
  decryptLicenseKey as workerDecryptLicenseKey,
  encryptLicenseKey as workerEncryptLicenseKey,
  generateCryptographicLicenseKey as workerGenerateLicenseKey,
  hashLicenseKey as workerHashLicenseKey,
} from '../server/worker/licenses/crypto';
import {
  ENTITLEMENT_AUDIENCE,
  ENTITLEMENT_GRACE_TTL_SECONDS,
  ENTITLEMENT_ISSUER,
  clearEntitlementSigningMaterialCache,
  getEntitlementPublicJwks as workerGetPublicJwks,
  signEs256EntitlementToken as workerSignEs256,
  verifyEs256EntitlementToken as workerVerifyEs256,
} from '../server/worker/licenses/entitlementSigning';
import { normalizeLicenseRecordOnRead } from '../server/worker/licenses/service';
import { resetWorkerRateLimits } from '../server/worker/rateLimit';
import { handleWorkerApiRequest } from '../server/worker/router';
import type { WorkerEnv, WorkerExecutionContext } from '../server/worker/types';

interface FirestoreOpCounters {
  gets: number;
  queries: number;
  writes: number;
  transactions: number;
}

function createInstrumentedMockFirestoreAdapter(): {
  adapter: WorkerFirestoreAdapter;
  collections: Map<string, Map<string, Record<string, any>>>;
  counters: FirestoreOpCounters;
  resetCounters: () => void;
} {
  const collections = new Map<string, Map<string, Record<string, any>>>();
  const counters: FirestoreOpCounters = {
    gets: 0,
    queries: 0,
    writes: 0,
    transactions: 0,
  };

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
      return Array.from(getCol(collectionName).entries()).map(([id, data]) => ({
        id,
        data: structuredClone(data),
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
        data: data ? structuredClone(data) : undefined,
      };
    },
    async batchGetDocuments(refs) {
      return Promise.all(
        refs.map((r) => adapter.getDocumentById(r.collectionName, r.docId))
      );
    },
    async queryDocumentsEq(collectionName, field, value, maxResults = 1) {
      counters.queries += 1;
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
      counters.writes += 1;
      const col = getCol(collectionName);
      if (options?.merge) {
        const prev = col.get(docId) || {};
        col.set(docId, { ...prev, ...structuredClone(data) });
      } else {
        col.set(docId, structuredClone(data));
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
            data: data ? structuredClone(data) : undefined,
          };
        },
        set(collectionName, docId, data, options) {
          stagedWrites.push(() => {
            counters.writes += 1;
            const col = getCol(collectionName);
            if (options?.merge) {
              const prev = col.get(docId) || {};
              col.set(docId, { ...prev, ...structuredClone(data) });
            } else {
              col.set(docId, structuredClone(data));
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
      counters.queries = 0;
      counters.writes = 0;
      counters.transactions = 0;
    },
  };
}

async function seedAuthenticatedUserSession(params: {
  collections: Map<string, Map<string, Record<string, any>>>;
  sessionSecret: string;
  userSub: string;
  email: string;
  emailVerified: boolean;
  name: string;
  nowMs: number;
}): Promise<string> {
  const users = params.collections.get('users') || new Map();
  params.collections.set('users', users);
  users.set(params.userSub, {
    id: params.userSub,
    googleSub: params.userSub,
    email: params.email,
    emailVerified: params.emailVerified,
    name: params.name,
    picture: 'https://lh3.googleusercontent.com/a/test-avatar',
    provider: 'google',
    createdAt: new Date(params.nowMs - 86_400_000).toISOString(),
    updatedAt: new Date(params.nowMs).toISOString(),
    lastLoginAt: new Date(params.nowMs).toISOString(),
  });

  const rawSessionId = `sess_${crypto.randomBytes(24).toString('hex')}`;
  const sessionIdHash = await hashSessionId(rawSessionId);
  const sessions = params.collections.get('user_sessions') || new Map();
  params.collections.set('user_sessions', sessions);
  sessions.set(sessionIdHash, {
    sessionIdHash,
    userSub: params.userSub,
    email: params.email,
    createdAt: new Date(params.nowMs).toISOString(),
    expiresAt: new Date(params.nowMs + 7 * 86_400_000).toISOString(),
    lastSeenAt: new Date(params.nowMs).toISOString(),
    revoked: false,
    userAgentHash: null,
  });

  const signedCookie = await signSessionCookieValue(rawSessionId, params.sessionSecret);
  return `${USER_SESSION_COOKIE_NAME}=${signedCookie}`;
}

function decodeJwtParts(token: string): {
  header: Record<string, any>;
  payload: Record<string, any>;
  sigBytes: Buffer;
} {
  const [h, p, s] = token.split('.');
  return {
    header: JSON.parse(Buffer.from(h, 'base64url').toString('utf-8')),
    payload: JSON.parse(Buffer.from(p, 'base64url').toString('utf-8')),
    sigBytes: Buffer.from(s, 'base64url'),
  };
}

async function runTests(): Promise<void> {
  console.log('Running Phase 1D Cloudflare Worker Account & License Tests...\n');

  resetWorkerRateLimits();
  clearEntitlementSigningMaterialCache();

  const ecPair1 = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const ecPair1Pkcs8Pem = ecPair1.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const ecPair1Sec1Pem = ecPair1.privateKey.export({ type: 'sec1', format: 'pem' }).toString();

  const ecPair2 = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const ecPair2Pkcs8Pem = ecPair2.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

  const encryptionSecret = 'zoya_phase1d_aes256gcm_secret_key_material_0123456789abcdef';
  const sessionSecret = crypto.randomBytes(32).toString('hex');

  const baseEnv: WorkerEnv = {
    PUBLIC_SITE_URL: 'https://zoya.voicehq.workers.dev',
    SESSION_SECRET: sessionSecret,
    LICENSE_KEY_ENCRYPTION_SECRET: encryptionSecret,
    ADMIN_JWT_SECRET: 'zoya_admin_jwt_secret_32_bytes_minimum_length_required_ok',
    ENTITLEMENT_ES256_PRIVATE_KEY: ecPair1Pkcs8Pem,
    ENTITLEMENT_ES256_KEY_ID: 'zoya-es256-test-v1',
  };

  let fakeNowMs = 1798000000 * 1000;
  const mockCtx: WorkerExecutionContext = {
    waitUntil() {
      // no-op
    },
  };

  const { adapter, collections, counters, resetCounters } = createInstrumentedMockFirestoreAdapter();

  // Save/restore Node env vars touched for cross-runtime parity checks
  const savedNodeEncSecret = process.env.LICENSE_KEY_ENCRYPTION_SECRET;
  const savedNodeEs256Key = process.env.ENTITLEMENT_ES256_PRIVATE_KEY;
  const savedNodeEs256Kid = process.env.ENTITLEMENT_ES256_KEY_ID;
  const savedNodeEs256Add = process.env.ENTITLEMENT_ES256_ADDITIONAL_PUBLIC_JWKS;

  process.env.LICENSE_KEY_ENCRYPTION_SECRET = encryptionSecret;
  process.env.ENTITLEMENT_ES256_PRIVATE_KEY = ecPair1Pkcs8Pem;
  process.env.ENTITLEMENT_ES256_KEY_ID = 'zoya-es256-test-v1';
  delete process.env.ENTITLEMENT_ES256_ADDITIONAL_PUBLIC_JWKS;

  try {
    // -------------------------------------------------------------------------
    // TEST 1: Node <-> Worker License Key Hashing & AES-256-GCM Interoperability
    // -------------------------------------------------------------------------
    {
      const sampleKey = workerGenerateLicenseKey();
      assert.equal(nodeLicenses.isValidLicenseKeyFormat(sampleKey), true);

      const nodeHash = nodeLicenses.hashLicenseKey(`  ${sampleKey.toLowerCase()}  `);
      const workerHash = await workerHashLicenseKey(sampleKey);
      assert.equal(workerHash, nodeHash, 'Key hash must match byte-for-byte with Node');

      const licenseId = 'lic_interop_test_001';
      const nodeCipher = nodeLicenses.encryptLicenseKey(sampleKey, licenseId);
      const workerPlain = await workerDecryptLicenseKey(nodeCipher, licenseId, baseEnv);
      assert.equal(workerPlain, sampleKey, 'Worker must decrypt Node-encrypted license keys');

      const workerCipher = await workerEncryptLicenseKey(sampleKey, licenseId, baseEnv);
      assert.match(workerCipher, /^[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$/);
      const nodePlain = nodeLicenses.decryptLicenseKey(workerCipher, licenseId);
      assert.equal(nodePlain, sampleKey, 'Node must decrypt Worker-encrypted license keys');

      // AAD binding + fail-closed checks
      await assert.rejects(
        () => workerDecryptLicenseKey(workerCipher, 'lic_wrong_id', baseEnv),
        /authenticate data/i
      );
      await assert.rejects(
        () => workerEncryptLicenseKey(sampleKey, licenseId, { LICENSE_KEY_ENCRYPTION_SECRET: 'short' }),
        /too short|ENCRYPTION_NOT_CONFIGURED/i
      );

      // Legacy Vercel secret fallback & primary-only encryption tests
      const legacySecret = 'zoya_vercel_legacy_encryption_secret_32_bytes_min_ok';
      const primarySecret = encryptionSecret;
      const savedNodeSecret = process.env.LICENSE_KEY_ENCRYPTION_SECRET;
      process.env.LICENSE_KEY_ENCRYPTION_SECRET = legacySecret;
      const vercelEncryptedCipher = nodeLicenses.encryptLicenseKey(sampleKey, licenseId);
      process.env.LICENSE_KEY_ENCRYPTION_SECRET = savedNodeSecret;

      const workerEnvWithLegacy: WorkerEnv = {
        ...baseEnv,
        LICENSE_KEY_ENCRYPTION_SECRET: primarySecret,
        LICENSE_KEY_ENCRYPTION_LEGACY_SECRET: legacySecret,
      };

      const decryptedVercelKey = await workerDecryptLicenseKey(vercelEncryptedCipher, licenseId, workerEnvWithLegacy);
      assert.equal(decryptedVercelKey, sampleKey, 'Worker must decrypt Vercel-encrypted license using legacy secret fallback');

      // New licenses must encrypt using primary secret only
      const newWorkerCipher = await workerEncryptLicenseKey(sampleKey, licenseId, workerEnvWithLegacy);
      const decryptedPrimaryOnly = await workerDecryptLicenseKey(newWorkerCipher, licenseId, baseEnv);
      assert.equal(decryptedPrimaryOnly, sampleKey, 'New licenses must encrypt with primary secret');

      // Incorrect legacy secret must fail closed
      const workerEnvWrongLegacy: WorkerEnv = {
        ...baseEnv,
        LICENSE_KEY_ENCRYPTION_SECRET: primarySecret,
        LICENSE_KEY_ENCRYPTION_LEGACY_SECRET: 'wrong_legacy_secret_32_bytes_minimum_length_required_here',
      };
      await assert.rejects(
        () => workerDecryptLicenseKey(vercelEncryptedCipher, licenseId, workerEnvWrongLegacy),
        /authenticate data/i
      );

      console.log('  ✓ Test 1: Byte-for-byte SHA-256 & AES-256-GCM interoperability and legacy decryption fallback verified.');
    }

    // -------------------------------------------------------------------------
    // TEST 2: ES256 Signing (PKCS#8 + SEC1), P1363 64-byte Format, JWKS & Rotation
    // -------------------------------------------------------------------------
    {
      assert.equal(ENTITLEMENT_ISSUER, 'https://zoya.voicehq.workers.dev');
      assert.equal(nodeEntitlement.ENTITLEMENT_ISSUER, 'https://zoya.voicehq.workers.dev');
      assert.equal((nodeEntitlement as Record<string, unknown>).LEGACY_ENTITLEMENT_ISSUER, undefined);
      assert.equal((nodeEntitlement as Record<string, unknown>).ALLOWED_ENTITLEMENT_ISSUERS, undefined);
      assert.equal(ENTITLEMENT_AUDIENCE, 'com.riyajul.zoya');
      assert.equal(ENTITLEMENT_GRACE_TTL_SECONDS, 30 * 24 * 60 * 60);

      const nodeJwks = nodeEntitlement.getEntitlementPublicJwks();
      const workerJwks = await workerGetPublicJwks(baseEnv);
      assert.deepEqual(workerJwks, nodeJwks, 'Worker JWKS must match Node JWKS identically');
      assert.deepEqual(Object.keys(workerJwks.keys[0]).sort(), ['crv', 'kid', 'kty', 'x', 'y']);

      // SEC1 ("BEGIN EC PRIVATE KEY") PEM equivalence (without explicit kid -> deterministic RFC 7638 kid)
      const sec1Env: WorkerEnv = {
        ...baseEnv,
        ENTITLEMENT_ES256_KEY_ID: undefined,
        ENTITLEMENT_ES256_PRIVATE_KEY: ecPair1Sec1Pem,
      };
      const pkcs8AutoKidEnv: WorkerEnv = {
        ...baseEnv,
        ENTITLEMENT_ES256_KEY_ID: undefined,
        ENTITLEMENT_ES256_PRIVATE_KEY: ecPair1Pkcs8Pem,
      };
      const jwksFromSec1 = await workerGetPublicJwks(sec1Env);
      const jwksFromPkcs8Auto = await workerGetPublicJwks(pkcs8AutoKidEnv);
      assert.deepEqual(
        jwksFromSec1,
        jwksFromPkcs8Auto,
        'SEC1 EC PRIVATE KEY PEM must derive identical public JWK and RFC 7638 kid'
      );

      // Cross-sign & verify Node <-> Worker + IEEE P1363 64-byte check
      const nowSec = Math.floor(fakeNowMs / 1000);
      const sampleKey = workerGenerateLicenseKey();
      const sampleHash = await workerHashLicenseKey(sampleKey);
      const workerToken = await workerSignEs256(
        {
          licenseId: 'lic_es256_001',
          keyHash: sampleHash,
          maskedKey: 'ZOYA-••••-••••-ABCD',
          activatedAt: new Date(fakeNowMs).toISOString(),
          deviceId: 'android_es256_pixel9_001',
          bindingVersion: 2,
        },
        baseEnv,
        nowSec
      );

      const { header, payload, sigBytes } = decodeJwtParts(workerToken);
      assert.deepEqual(header, { alg: 'ES256', typ: 'JWT', kid: 'zoya-es256-test-v1' });
      assert.equal(sigBytes.byteLength, 64, 'ES256 signature must be 64-byte IEEE P1363');
      assert.equal(payload.iss, 'https://zoya.voicehq.workers.dev');
      assert.equal(payload.aud, 'com.riyajul.zoya');
      assert.equal(payload.exp, nowSec + ENTITLEMENT_GRACE_TTL_SECONDS);

      // Verify Worker-signed token with Node verifier & Node-signed token with Worker verifier
      const nodeVerified = nodeEntitlement.verifyEs256EntitlementToken(workerToken, {
        expectedKeyHash: sampleHash,
        expectedDeviceId: 'android_es256_pixel9_001',
        expectedBindingVersion: 2,
        nowSec: nowSec + 100,
      });
      assert.equal(nodeVerified.valid, true, `Node failed to verify Worker ES256 token: ${nodeVerified.reason}`);

      const nodeToken = nodeEntitlement.signEs256EntitlementToken(
        {
          licenseId: 'lic_es256_001',
          keyHash: sampleHash,
          maskedKey: 'ZOYA-••••-••••-ABCD',
          activatedAt: new Date(fakeNowMs).toISOString(),
          deviceId: 'android_es256_pixel9_001',
          bindingVersion: 2,
        },
        nowSec
      );
      const workerVerified = await workerVerifyEs256(nodeToken, baseEnv, {
        expectedKeyHash: sampleHash,
        expectedDeviceId: 'android_es256_pixel9_001',
        expectedBindingVersion: 2,
        nowSec: nowSec + 100,
      });
      assert.equal(workerVerified.valid, true, `Worker failed to verify Node ES256 token: ${workerVerified.reason}`);

      // Key rotation + HS256 / tampering / expiry rejections
      const rotatedEnv: WorkerEnv = {
        ...baseEnv,
        ENTITLEMENT_ES256_PRIVATE_KEY: ecPair2Pkcs8Pem,
        ENTITLEMENT_ES256_KEY_ID: 'zoya-es256-test-v2',
        ENTITLEMENT_ES256_ADDITIONAL_PUBLIC_JWKS: JSON.stringify([
          { ...workerJwks.keys[0], d: 'MUST_BE_STRIPPED' },
        ]),
      };
      const rotatedJwksRes = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/licenses/jwks'),
        rotatedEnv,
        mockCtx,
        { firestore: adapter, nowMsFn: () => fakeNowMs }
      );
      assert.equal(rotatedJwksRes.status, 200);
      assert.ok(rotatedJwksRes.headers.get('cache-control')?.includes('public'));
      const rotatedJwksJson = (await rotatedJwksRes.json()) as any;
      assert.equal(rotatedJwksJson.keys.length, 2);
      assert.equal(rotatedJwksJson.keys[1].d, undefined);

      const oldTokenDuringRotation = await workerVerifyEs256(workerToken, rotatedEnv, { nowSec });
      assert.equal(oldTokenDuringRotation.valid, true, 'Retired key in ADDITIONAL_PUBLIC_JWKS must verify older token');

      const expiredCheck = await workerVerifyEs256(workerToken, baseEnv, {
        nowSec: nowSec + ENTITLEMENT_GRACE_TTL_SECONDS + 1,
      });
      assert.equal(expiredCheck.valid, false);

      const hs256Fake = `${Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT', kid: 'zoya-es256-test-v1' })).toString('base64url')}.${workerToken.split('.')[1]}.${workerToken.split('.')[2]}`;
      assert.equal((await workerVerifyEs256(hs256Fake, baseEnv, { nowSec })).valid, false);

      console.log('  ✓ Test 2: ES256 IEEE P1363 signing, SEC1/PKCS#8 parity, JWKS, and key rotation verified.');
    }

    // -------------------------------------------------------------------------
    // TEST 2b: Exclusive Cloudflare JWT Issuer & Strict Non-Cloudflare Rejection
    // -------------------------------------------------------------------------
    {
      const nowSec = Math.floor(fakeNowMs / 1000);
      const migKey = workerGenerateLicenseKey();
      const migKeyHash = await workerHashLicenseKey(migKey);
      const migDeviceId = 'android_migration_device_01';

      const signWithCustomIssuer = (issValue: unknown, keyObj = ecPair1.privateKey, kid = 'zoya-es256-test-v1') => {
        const headerB64 = Buffer.from(
          JSON.stringify({ alg: 'ES256', typ: 'JWT', kid }),
          'utf-8'
        ).toString('base64url');
        const claimsObj: Record<string, unknown> = {
          aud: ENTITLEMENT_AUDIENCE,
          licenseId: 'lic_issuer_mig_001',
          bindingVersion: 1,
          status: 'active',
          deviceId: migDeviceId,
          maskedKey: 'ZOYA-••••-••••-MIG1',
          kh: migKeyHash,
          act: new Date(fakeNowMs).toISOString(),
          iat: nowSec,
          exp: nowSec + ENTITLEMENT_GRACE_TTL_SECONDS,
        };
        if (issValue !== undefined) {
          claimsObj.iss = issValue;
        }
        const payloadB64 = Buffer.from(JSON.stringify(claimsObj), 'utf-8').toString('base64url');
        const signingInput = `${headerB64}.${payloadB64}`;
        const sig = crypto.sign('sha256', Buffer.from(signingInput, 'utf-8'), {
          key: keyObj,
          dsaEncoding: 'ieee-p1363',
        });
        return `${signingInput}.${sig.toString('base64url')}`;
      };

      // 1. Newly signed Worker & Node JWTs exclusively emit the Cloudflare issuer
      const freshWorkerToken = await workerSignEs256(
        {
          licenseId: 'lic_issuer_mig_001',
          keyHash: migKeyHash,
          maskedKey: 'ZOYA-••••-••••-MIG1',
          activatedAt: new Date(fakeNowMs).toISOString(),
          deviceId: migDeviceId,
          bindingVersion: 1,
        },
        baseEnv,
        nowSec
      );
      assert.equal(decodeJwtParts(freshWorkerToken).payload.iss, 'https://zoya.voicehq.workers.dev');
      const freshWorkerVerified = await workerVerifyEs256(freshWorkerToken, baseEnv, {
        expectedKeyHash: migKeyHash,
        expectedDeviceId: migDeviceId,
        expectedLicenseId: 'lic_issuer_mig_001',
        expectedBindingVersion: 1,
        nowSec: nowSec + 60,
      });
      assert.equal(freshWorkerVerified.valid, true);
      assert.equal(freshWorkerVerified.payload?.iss, 'https://zoya.voicehq.workers.dev');

      const freshNodeToken = nodeEntitlement.signEs256EntitlementToken(
        {
          licenseId: 'lic_issuer_mig_001',
          keyHash: migKeyHash,
          maskedKey: 'ZOYA-••••-••••-MIG1',
          activatedAt: new Date(fakeNowMs).toISOString(),
          deviceId: migDeviceId,
          bindingVersion: 1,
        },
        nowSec
      );
      assert.equal(decodeJwtParts(freshNodeToken).payload.iss, 'https://zoya.voicehq.workers.dev');

      // 2. Canonical Cloudflare token works in POST /api/licenses/validate offline grace fallback during Firestore outage
      const cfOfflineGraceRes = await handleWorkerApiRequest(
        new Request('https://zoya.voicehq.workers.dev/api/licenses/validate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            licenseKey: migKey,
            entitlementToken: freshWorkerToken,
            deviceInfo: {
              deviceId: migDeviceId,
              deviceModel: 'Pixel 8',
              androidVersion: '14',
              appVersion: '1.0.3',
            },
          }),
        }),
        baseEnv,
        mockCtx,
        { firestore: null, nowMsFn: () => fakeNowMs + 60_000 }
      );
      assert.equal(cfOfflineGraceRes.status, 200);
      const cfOfflineGraceJson = (await cfOfflineGraceRes.json()) as any;
      assert.equal(cfOfflineGraceJson.valid, true);
      assert.equal(cfOfflineGraceJson.isOfflineGrace, true);

      // 3. Retired/non-Cloudflare, trailing-slash, HTTP, empty, missing, and unknown issuers MUST ALL fail verification & offline grace
      const nonCloudflareIssuers: unknown[] = [
        'https://zoyalive.example.app',
        'https://legacy-origin.example.com',
        'https://zoyalive.workers.dev',
        'https://evil.example.com',
        'https://zoya.voicehq.workers.dev/',
        'http://zoya.voicehq.workers.dev',
        'https://zoya.voicehq.workers.dev.evil.com',
        'HTTPS://ZOYA.VOICEHQ.WORKERS.DEV',
        '',
        '   ',
        null,
        undefined,
        12345,
      ];
      for (const badIss of nonCloudflareIssuers) {
        const badIssToken = signWithCustomIssuer(badIss);
        const wRes = await workerVerifyEs256(badIssToken, baseEnv, {
          expectedKeyHash: migKeyHash,
          expectedDeviceId: migDeviceId,
          nowSec: nowSec + 10,
        });
        assert.equal(wRes.valid, false, `Worker must reject non-Cloudflare issuer ${JSON.stringify(badIss)}`);
        assert.match(wRes.reason || '', /issuer \(iss\) mismatch/i);

        const nRes = nodeEntitlement.verifyEs256EntitlementToken(badIssToken, {
          expectedKeyHash: migKeyHash,
          expectedDeviceId: migDeviceId,
          nowSec: nowSec + 10,
        });
        assert.equal(nRes.valid, false, `Node must reject non-Cloudflare issuer ${JSON.stringify(badIss)}`);
        assert.match(nRes.reason || '', /issuer \(iss\) mismatch/i);
      }

      const rejectedOfflineGraceRes = await handleWorkerApiRequest(
        new Request('https://zoya.voicehq.workers.dev/api/licenses/validate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            licenseKey: migKey,
            entitlementToken: signWithCustomIssuer('https://zoyalive.example.app'),
            deviceInfo: {
              deviceId: migDeviceId,
              deviceModel: 'Pixel 8',
              androidVersion: '14',
              appVersion: '1.0.2',
            },
          }),
        }),
        baseEnv,
        mockCtx,
        { firestore: null, nowMsFn: () => fakeNowMs + 60_000 }
      );
      assert.equal(rejectedOfflineGraceRes.status, 503, 'Non-Cloudflare issuer must never pass offline grace validation');

      // 4. Default origin resolver points exclusively to Cloudflare Workers
      assert.equal(resolveWorkerRequestOrigin(new Request('about:blank'), {}), 'https://zoya.voicehq.workers.dev');

      console.log('  ✓ Test 2b: Exclusive Cloudflare JWT issuer, strict non-Cloudflare rejection & offline grace enforcement verified.');
    }

    // -------------------------------------------------------------------------
    // TEST 3: GET /api/licenses/jwks & Unconfigured Fail-Closed Behavior
    // -------------------------------------------------------------------------
    {
      const jwksMethodErr = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/licenses/jwks', { method: 'POST' }),
        baseEnv,
        mockCtx,
        { firestore: adapter }
      );
      assert.equal(jwksMethodErr.status, 405);

      // Path alias normalization (/licenses/jwks and ?__route=/api/licenses/jwks)
      const aliasRes = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/licenses/jwks'),
        baseEnv,
        mockCtx,
        { firestore: adapter }
      );
      assert.equal(aliasRes.status, 200);
      assert.equal(aliasRes.headers.get('access-control-allow-origin'), '*');

      const rewriteRes = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/devices/register?__route=/api/licenses/jwks'),
        baseEnv,
        mockCtx,
        { firestore: adapter }
      );
      assert.equal(rewriteRes.status, 200);

      // Missing signing key fails closed with 503
      const unconfJwks = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/licenses/jwks'),
        { ...baseEnv, ENTITLEMENT_ES256_PRIVATE_KEY: '' },
        mockCtx,
        { firestore: adapter }
      );
      assert.equal(unconfJwks.status, 503);
      assert.equal(((await unconfJwks.json()) as any).code, 'ENTITLEMENT_SIGNING_NOT_CONFIGURED');

      // OPTIONS preflight
      const opts = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/licenses/activate', { method: 'OPTIONS' }),
        baseEnv,
        mockCtx,
        { firestore: adapter }
      );
      assert.equal(opts.status, 204);
      assert.equal(opts.headers.get('access-control-allow-origin'), '*');

      console.log('  ✓ Test 3: JWKS aliases, public CORS preflight, and fail-closed signing checks verified.');
    }

    // -------------------------------------------------------------------------
    // TEST 3b: Fresh Single-Key Production Setup (Auto-Derived kid, Optional Additional JWKS)
    // -------------------------------------------------------------------------
    {
      const freshBaseEnv: WorkerEnv = {
        PUBLIC_SITE_URL: 'https://zoya.voicehq.workers.dev',
        ENTITLEMENT_ES256_PRIVATE_KEY: ecPair1Pkcs8Pem,
        // ENTITLEMENT_ES256_KEY_ID intentionally omitted -> auto-derived RFC 7638 kid
        // ENTITLEMENT_ES256_ADDITIONAL_PUBLIC_JWKS intentionally omitted -> optional
      };

      const expectedPubJwk = crypto
        .createPublicKey(ecPair1.privateKey)
        .export({ format: 'jwk' }) as { kty: string; crv: string; x: string; y: string };
      const expectedCanonical = JSON.stringify({
        crv: expectedPubJwk.crv,
        kty: expectedPubJwk.kty,
        x: expectedPubJwk.x,
        y: expectedPubJwk.y,
      });
      const expectedDerivedKid = `zoya-es256-${crypto
        .createHash('sha256')
        .update(expectedCanonical, 'utf-8')
        .digest('hex')
        .slice(0, 16)}`;

      // Optional ENTITLEMENT_ES256_ADDITIONAL_PUBLIC_JWKS variants (omitted, "", "[]", '{"keys":[]}')
      for (const optionalAdditional of [undefined, '', '   ', '[]', '{"keys":[]}']) {
        const variantEnv: WorkerEnv = {
          ...freshBaseEnv,
          ...(optionalAdditional !== undefined
            ? { ENTITLEMENT_ES256_ADDITIONAL_PUBLIC_JWKS: optionalAdditional }
            : {}),
        };
        const res = await handleWorkerApiRequest(
          new Request('https://zoya.voicehq.workers.dev/api/licenses/jwks'),
          variantEnv,
          mockCtx,
          { firestore: adapter, nowMsFn: () => fakeNowMs }
        );
        assert.equal(res.status, 200, 'GET /api/licenses/jwks must return HTTP 200 for fresh single-key setup');
        assert.equal(res.headers.get('access-control-allow-origin'), '*');
        assert.ok(res.headers.get('cache-control')?.includes('public'));
        const body = (await res.json()) as { keys: Array<Record<string, unknown>> };
        assert.equal(body.keys.length, 1);
        assert.deepEqual(Object.keys(body.keys[0]).sort(), ['crv', 'kid', 'kty', 'x', 'y']);
        assert.equal(body.keys[0].kid, expectedDerivedKid);
        assert.equal(body.keys[0].x, expectedPubJwk.x);
        assert.equal(body.keys[0].y, expectedPubJwk.y);
        assert.equal(body.keys[0].d, undefined);
      }

      // Explicit ENTITLEMENT_ES256_KEY_ID matching the derived kid produces identical JWKS & JWT header
      const pinnedKidEnv: WorkerEnv = {
        ...freshBaseEnv,
        ENTITLEMENT_ES256_KEY_ID: expectedDerivedKid,
      };
      const pinnedJwksRes = await handleWorkerApiRequest(
        new Request('https://zoya.voicehq.workers.dev/api/licenses/jwks'),
        pinnedKidEnv,
        mockCtx,
        { firestore: adapter, nowMsFn: () => fakeNowMs }
      );
      assert.equal(pinnedJwksRes.status, 200);
      const pinnedJwks = (await pinnedJwksRes.json()) as { keys: Array<{ kid: string; kty: 'EC'; crv: 'P-256'; x: string; y: string }> };
      assert.equal(pinnedJwks.keys[0].kid, expectedDerivedKid);

      // Sign & verify end-to-end (including standalone offline WebCrypto verification using ONLY /api/licenses/jwks)
      const nowSec = Math.floor(fakeNowMs / 1000);
      const freshKey = workerGenerateLicenseKey();
      const freshKeyHash = await workerHashLicenseKey(freshKey);
      const freshToken = await workerSignEs256(
        {
          licenseId: 'lic_fresh_es256_001',
          keyHash: freshKeyHash,
          maskedKey: 'ZOYA-••••-••••-FRSH',
          activatedAt: new Date(fakeNowMs).toISOString(),
          deviceId: 'android_fresh_pixel9_001',
          bindingVersion: 1,
        },
        pinnedKidEnv,
        nowSec
      );

      const decoded = decodeJwtParts(freshToken);
      assert.deepEqual(decoded.header, { alg: 'ES256', typ: 'JWT', kid: expectedDerivedKid });
      assert.equal(decoded.sigBytes.byteLength, 64);

      const verified = await workerVerifyEs256(freshToken, freshBaseEnv, {
        expectedKeyHash: freshKeyHash,
        expectedDeviceId: 'android_fresh_pixel9_001',
        expectedLicenseId: 'lic_fresh_es256_001',
        expectedBindingVersion: 1,
        nowSec: nowSec + 30,
      });
      assert.equal(verified.valid, true, `Fresh ES256 token verification failed: ${verified.reason}`);

      const standalonePubKey = await crypto.webcrypto.subtle.importKey(
        'jwk',
        {
          kty: pinnedJwks.keys[0].kty,
          crv: pinnedJwks.keys[0].crv,
          x: pinnedJwks.keys[0].x,
          y: pinnedJwks.keys[0].y,
          ext: true,
        },
        { name: 'ECDSA', namedCurve: 'P-256' },
        false,
        ['verify']
      );
      const signingInput = freshToken.split('.').slice(0, 2).join('.');
      const standaloneOk = await crypto.webcrypto.subtle.verify(
        { name: 'ECDSA', hash: 'SHA-256' },
        standalonePubKey,
        decoded.sigBytes,
        new TextEncoder().encode(signingInput)
      );
      assert.equal(standaloneOk, true, 'Standalone offline verification using GET /api/licenses/jwks must succeed');

      // Legacy token signed by an old unavailable key (e.g. zoya-es256-prod-2) fails cleanly when not in additional JWKS
      const legacyToken = await workerSignEs256(
        {
          licenseId: 'lic_legacy_v102_001',
          keyHash: freshKeyHash,
          maskedKey: 'ZOYA-••••-••••-OLD2',
          activatedAt: new Date(fakeNowMs).toISOString(),
          deviceId: 'android_legacy_v102_001',
          bindingVersion: 1,
        },
        {
          ENTITLEMENT_ES256_PRIVATE_KEY: ecPair2Pkcs8Pem,
          ENTITLEMENT_ES256_KEY_ID: 'zoya-es256-prod-2',
        },
        nowSec
      );
      const legacyVerifyOnFresh = await workerVerifyEs256(legacyToken, pinnedKidEnv, { nowSec });
      assert.equal(legacyVerifyOnFresh.valid, false);
      assert.match(legacyVerifyOnFresh.reason || '', /unknown/i);

      console.log('  ✓ Test 3b: Fresh single-key ES256 setup (derived kid, optional additional JWKS, standalone JWKS verify, legacy unknown-kid rejection) verified.');
    }

    // -------------------------------------------------------------------------
    // TEST 4: Android License Flow (/activate, /verify, /validate + Offline Grace)
    // -------------------------------------------------------------------------
    const ownerSub = 'google_sub_owner_1001';
    const ownerEmail = 'owner@zoyalive.example';
    const ownerLicId = 'lic_stage2_flow_001';
    const ownerRawKey = 'ZOYA-K9M2-P4Q7-R8W3';
    const ownerKeyHash = await workerHashLicenseKey(ownerRawKey);
    const ownerEncryptedKey = await workerEncryptLicenseKey(ownerRawKey, ownerLicId, baseEnv);

    const licensesCol = collections.get('licenses') || new Map();
    collections.set('licenses', licensesCol);
    licensesCol.set(ownerLicId, {
      id: ownerLicId,
      keyHash: ownerKeyHash,
      maskedKey: 'ZOYA-••••-••••-R8W3',
      keyLastFour: 'R8W3',
      encryptedKey: ownerEncryptedKey,
      customerName: 'Riyajul',
      customerEmail: ownerEmail,
      userSub: null,
      licenseType: 'Lifetime',
      status: 'unactivated',
      createdBy: { email: 'admin@zoya.ai', name: 'Admin' },
      createdAt: new Date(fakeNowMs - 10_000).toISOString(),
      updatedAt: new Date(fakeNowMs - 10_000).toISOString(),
      activatedAt: null,
      revokedAt: null,
      revokedBy: null,
      revokeReason: null,
      linkedDevice: null,
      lastSeenAt: null,
      validationCount: 0,
      bindingVersion: 1,
      lastUnboundAt: null,
      lastUserUnboundAt: null,
      unbindCount: 0,
      lastUnboundDeviceId: null,
      deviceFcmToken: null,
      deviceFcmTokenUpdatedAt: null,
      auditLog: [],
    });

    const phone1 = {
      deviceId: 'android_realme_p1_0001',
      deviceModel: 'Realme P1 5G',
      androidVersion: 'Android 15',
      appVersion: '2.9.0',
    };
    const phone2 = {
      deviceId: 'android_pixel_9_pro_0002',
      deviceModel: 'Google Pixel 9 Pro',
      androidVersion: 'Android 15',
      appVersion: '2.9.0',
    };

    let phone1EntitlementToken = '';
    {
      // 4a. verify before activation -> 403 LICENSE_NOT_ACTIVATED (strict read-only)
      resetCounters();
      const verifyUnact = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/licenses/verify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ licenseKey: ownerRawKey, deviceInfo: phone1 }),
        }),
        baseEnv,
        mockCtx,
        { firestore: adapter, nowMsFn: () => fakeNowMs }
      );
      assert.equal(verifyUnact.status, 403);
      assert.equal(((await verifyUnact.json()) as any).code, 'LICENSE_NOT_ACTIVATED');
      assert.equal(counters.writes, 0);

      // 4b. activate when signing key unconfigured -> 503 and MUST NOT mutate Firestore
      const unconfAct = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/licenses/activate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ licenseKey: ownerRawKey, deviceInfo: phone1 }),
        }),
        { ...baseEnv, ENTITLEMENT_ES256_PRIVATE_KEY: '' },
        mockCtx,
        { firestore: adapter, nowMsFn: () => fakeNowMs }
      );
      assert.equal(unconfAct.status, 503);
      assert.equal(licensesCol.get(ownerLicId)?.status, 'unactivated');

      // 4c. First activation on Phone 1 -> 200, binds device, writes once
      resetCounters();
      const act1 = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/licenses/activate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ licenseKey: ownerRawKey, deviceInfo: phone1 }),
        }),
        baseEnv,
        mockCtx,
        { firestore: adapter, nowMsFn: () => fakeNowMs }
      );
      assert.equal(act1.status, 200);
      const act1Json = (await act1.json()) as any;
      assert.equal(act1Json.valid, true);
      assert.equal(act1Json.license.bindingVersion, 1);
      assert.equal(act1Json.license.linkedDevice.deviceId, phone1.deviceId);
      assert.equal(counters.writes, 1);
      phone1EntitlementToken = act1Json.entitlementToken;
      assert.ok(phone1EntitlementToken.split('.').length === 3);

      // 4d. Duplicate activation on SAME device -> 200 with ZERO writes or transactions
      resetCounters();
      const actAgain = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/licenses/activate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ licenseKey: ownerRawKey, deviceInfo: phone1 }),
        }),
        baseEnv,
        mockCtx,
        { firestore: adapter, nowMsFn: () => fakeNowMs }
      );
      assert.equal(actAgain.status, 200);
      assert.equal(counters.writes, 0, 'Duplicate same-device activation must not write to Firestore');
      assert.equal(counters.transactions, 0);

      // 4e. Verify on Phone 1 -> 200 read-only; Phone 2 -> 403 DEVICE_MISMATCH
      resetCounters();
      const verifyOk = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/licenses/verify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ licenseKey: ownerRawKey, deviceInfo: phone1 }),
        }),
        baseEnv,
        mockCtx,
        { firestore: adapter, nowMsFn: () => fakeNowMs }
      );
      assert.equal(verifyOk.status, 200);
      assert.equal(counters.writes, 0);

      const verifyMismatch = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/licenses/verify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ licenseKey: ownerRawKey, deviceInfo: phone2 }),
        }),
        baseEnv,
        mockCtx,
        { firestore: adapter, nowMsFn: () => fakeNowMs }
      );
      assert.equal(verifyMismatch.status, 403);
      assert.equal(((await verifyMismatch.json()) as any).code, 'DEVICE_MISMATCH');

      // 4f. Validate within 24h throttle -> 0 writes; after 24h -> 1 write updating validationCount
      resetCounters();
      fakeNowMs += 3600 * 1000; // +1 hour
      const valThrottled = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/licenses/validate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ licenseKey: ownerRawKey, deviceInfo: phone1 }),
        }),
        baseEnv,
        mockCtx,
        { firestore: adapter, nowMsFn: () => fakeNowMs }
      );
      assert.equal(valThrottled.status, 200);
      assert.equal(counters.writes, 0, '24-hour validate throttle must skip redundant Firestore writes');

      fakeNowMs += 25 * 3600 * 1000; // >24 hours past lastSeenAt
      resetCounters();
      const valRefreshed = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/licenses/validate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ licenseKey: ownerRawKey, deviceInfo: phone1 }),
        }),
        baseEnv,
        mockCtx,
        { firestore: adapter, nowMsFn: () => fakeNowMs }
      );
      assert.equal(valRefreshed.status, 200);
      assert.equal(counters.writes, 1);
      assert.equal(licensesCol.get(ownerLicId)?.validationCount, 2);

      // 4g. Offline grace during Firestore outage (firestore: null)
      const offlineOk = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/licenses/validate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            licenseKey: ownerRawKey,
            entitlementToken: phone1EntitlementToken,
            deviceInfo: phone1,
          }),
        }),
        baseEnv,
        mockCtx,
        { firestore: null, nowMsFn: () => fakeNowMs }
      );
      assert.equal(offlineOk.status, 200);
      const offlineOkJson = (await offlineOk.json()) as any;
      assert.equal(offlineOkJson.isOfflineGrace, true);

      const offlineWrongPhone = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/licenses/activate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            licenseKey: ownerRawKey,
            entitlementToken: phone1EntitlementToken,
            deviceInfo: phone2,
          }),
        }),
        baseEnv,
        mockCtx,
        { firestore: null, nowMsFn: () => fakeNowMs }
      );
      assert.equal(offlineWrongPhone.status, 403);
      assert.equal(((await offlineWrongPhone.json()) as any).code, 'DEVICE_MISMATCH');

      console.log('  ✓ Test 4: Android activate, verify, validate 24h throttle, and ES256 offline grace verified.');
    }

    // -------------------------------------------------------------------------
    // TEST 5: Account Dashboard, Reveal, Self-Service Unbind & Cooldown, Logout
    // -------------------------------------------------------------------------
    {
      const ownerCookie = await seedAuthenticatedUserSession({
        collections,
        sessionSecret,
        userSub: ownerSub,
        email: ownerEmail,
        emailVerified: true,
        name: 'Riyajul',
        nowMs: fakeNowMs,
      });

      const otherCookie = await seedAuthenticatedUserSession({
        collections,
        sessionSecret,
        userSub: 'google_sub_other_9999',
        email: 'other@example.com',
        emailVerified: true,
        name: 'Other User',
        nowMs: fakeNowMs,
      });

      // Seed deviceFcmToken to confirm unbind clears it & never exposes it
      licensesCol.get(ownerLicId)!.deviceFcmToken = 'fcm_secret_token_phone1_xyz123456789';

      // 5a. Unauthenticated dashboard -> 401; Account OPTIONS does NOT expose wildcard '*'
      const unauthDash = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/account/dashboard'),
        baseEnv,
        mockCtx,
        { firestore: adapter, nowMsFn: () => fakeNowMs }
      );
      assert.equal(unauthDash.status, 401);

      const accountOpts = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/account/dashboard', {
          method: 'OPTIONS',
          headers: { Origin: 'https://evil.example.com' },
        }),
        baseEnv,
        mockCtx,
        { firestore: adapter }
      );
      assert.equal(accountOpts.status, 204);
      assert.equal(accountOpts.headers.get('access-control-allow-origin'), null);

      // 5b. Owner dashboard -> 200 with sanitized licenseSummary (no secrets/deviceId/fcmToken)
      const ownerDashRes = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/account/dashboard', {
          headers: { Cookie: ownerCookie },
        }),
        baseEnv,
        mockCtx,
        { firestore: adapter, nowMsFn: () => fakeNowMs }
      );
      assert.equal(ownerDashRes.status, 200);
      const dashText = await ownerDashRes.text();
      assert.equal(dashText.includes(ownerRawKey), false);
      assert.equal(dashText.includes('fcm_secret_token'), false);
      assert.equal(dashText.includes(phone1.deviceId), false, 'Account dashboard must not expose raw hardware deviceId');
      const dashJson = JSON.parse(dashText);
      assert.equal(dashJson.licenseSummary.status, 'active');
      assert.equal(dashJson.licenseSummary.license.canRevealKey, true);
      assert.equal(dashJson.licenseSummary.license.canUnbindDevice, true);

      // 5c. Reveal key: GET -> 405, Cross-origin POST -> 403 CSRF, Other user -> 403, Owner -> 200 key
      const revealGet = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/account/license/reveal', {
          method: 'GET',
          headers: { Cookie: ownerCookie },
        }),
        baseEnv,
        mockCtx,
        { firestore: adapter, nowMsFn: () => fakeNowMs }
      );
      assert.equal(revealGet.status, 405);

      const revealCsrf = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/account/license/reveal', {
          method: 'POST',
          headers: {
            Cookie: ownerCookie,
            Origin: 'https://attacker.example',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ licenseId: ownerLicId }),
        }),
        baseEnv,
        mockCtx,
        { firestore: adapter, nowMsFn: () => fakeNowMs }
      );
      assert.equal(revealCsrf.status, 403);
      assert.equal(((await revealCsrf.json()) as any).code, 'CSRF_ORIGIN_MISMATCH');

      const revealNonOwner = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/account/license/reveal', {
          method: 'POST',
          headers: {
            Cookie: otherCookie,
            Origin: 'https://zoyalive.workers.dev',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ licenseId: ownerLicId }),
        }),
        baseEnv,
        mockCtx,
        { firestore: adapter, nowMsFn: () => fakeNowMs }
      );
      assert.equal(revealNonOwner.status, 403);

      const revealOwner = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/account/license/reveal', {
          method: 'POST',
          headers: {
            Cookie: ownerCookie,
            Origin: 'https://zoyalive.workers.dev',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ licenseId: ownerLicId }),
        }),
        baseEnv,
        mockCtx,
        { firestore: adapter, nowMsFn: () => fakeNowMs }
      );
      assert.equal(revealOwner.status, 200);
      assert.equal(((await revealOwner.json()) as any).licenseKey, ownerRawKey);

      // 5d. Unbind rejects client-supplied deviceId (400 INVALID_REQUEST)
      const unbindClientDevice = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/account/license/unbind', {
          method: 'POST',
          headers: {
            Cookie: ownerCookie,
            Origin: 'https://zoyalive.workers.dev',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ deviceId: 'spoofed_device_id' }),
        }),
        baseEnv,
        mockCtx,
        { firestore: adapter, nowMsFn: () => fakeNowMs }
      );
      assert.equal(unbindClientDevice.status, 400);
      assert.equal(((await unbindClientDevice.json()) as any).code, 'INVALID_REQUEST');

      // 5e. Concurrent unbind race -> exactly 1 succeeds, 1 gets 400 LICENSE_NOT_BOUND
      const [unbindA, unbindB] = await Promise.all([
        handleWorkerApiRequest(
          new Request('https://zoyalive.workers.dev/api/account/license/unbind', {
            method: 'POST',
            headers: {
              Cookie: ownerCookie,
              Origin: 'https://zoyalive.workers.dev',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({}),
          }),
          baseEnv,
          mockCtx,
          { firestore: adapter, nowMsFn: () => fakeNowMs }
        ),
        handleWorkerApiRequest(
          new Request('https://zoyalive.workers.dev/api/account/license/unbind', {
            method: 'POST',
            headers: {
              Cookie: ownerCookie,
              Origin: 'https://zoyalive.workers.dev',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({}),
          }),
          baseEnv,
          mockCtx,
          { firestore: adapter, nowMsFn: () => fakeNowMs }
        ),
      ]);

      const unbindStatuses = [unbindA.status, unbindB.status].sort((a, b) => a - b);
      assert.deepEqual(unbindStatuses, [200, 400], 'Concurrent unbinds must allow strictly one atomic unbind');

      const docAfterUnbind = licensesCol.get(ownerLicId)!;
      assert.equal(docAfterUnbind.status, 'unactivated');
      assert.equal(docAfterUnbind.bindingVersion, 2);
      assert.equal(docAfterUnbind.unbindCount, 1);
      assert.equal(docAfterUnbind.linkedDevice, null);
      assert.equal(docAfterUnbind.lastUnboundDeviceId, phone1.deviceId);
      assert.equal(docAfterUnbind.deviceFcmToken, null);
      assert.equal(docAfterUnbind.userSub, ownerSub);

      // Previous unbound Phone 1 can reactivate successfully
      const prevPhoneReactivate = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/licenses/activate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ licenseKey: ownerRawKey, deviceInfo: phone1 }),
        }),
        baseEnv,
        mockCtx,
        { firestore: adapter, nowMsFn: () => fakeNowMs }
      );
      assert.equal(prevPhoneReactivate.status, 200, 'Same device must be able to reactivate after unlinking');

      // Unlink Phone 1 again after advancing past 24h cooldown to test Phone 2 activation
      fakeNowMs += 25 * 3600 * 1000;
      await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/account/license/unbind', {
          method: 'POST',
          headers: {
            Cookie: ownerCookie,
            Origin: 'https://zoyalive.workers.dev',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({}),
        }),
        baseEnv,
        mockCtx,
        { firestore: adapter, nowMsFn: () => fakeNowMs }
      );

      // New Phone 2 activates -> bindingVersion 2
      const actPhone2 = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/licenses/activate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ licenseKey: ownerRawKey, deviceInfo: phone2 }),
        }),
        baseEnv,
        mockCtx,
        { firestore: adapter, nowMsFn: () => fakeNowMs }
      );
      assert.equal(actPhone2.status, 200);
      assert.equal(((await actPhone2.json()) as any).license.bindingVersion, 3);

      // Immediate second self-service unbind hits 24h cooldown -> 429 UNBIND_COOLDOWN_ACTIVE
      const cooldownRes = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/account/license/unbind', {
          method: 'POST',
          headers: {
            Cookie: ownerCookie,
            Origin: 'https://zoyalive.workers.dev',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({}),
        }),
        baseEnv,
        mockCtx,
        { firestore: adapter, nowMsFn: () => fakeNowMs }
      );
      assert.equal(cooldownRes.status, 429);
      const cooldownJson = (await cooldownRes.json()) as any;
      assert.equal(cooldownJson.code, 'UNBIND_COOLDOWN_ACTIVE');
      assert.ok(cooldownJson.nextUnbindAvailableAt);

      // 5f. /api/account/license/logout preserves active device binding & invalidates web session
      const logoutRes = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/account/license/logout', {
          method: 'POST',
          headers: {
            Cookie: ownerCookie,
            Origin: 'https://zoyalive.workers.dev',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ licenseId: ownerLicId }),
        }),
        baseEnv,
        mockCtx,
        { firestore: adapter, nowMsFn: () => fakeNowMs }
      );
      assert.equal(logoutRes.status, 200);
      const logoutJson = (await logoutRes.json()) as any;
      assert.equal(logoutJson.loggedOut, true);
      assert.equal(logoutJson.deviceBindingPreserved, true);
      assert.equal(licensesCol.get(ownerLicId)?.status, 'active');
      assert.equal(licensesCol.get(ownerLicId)?.linkedDevice?.deviceId, phone2.deviceId);
      assert.equal(licensesCol.get(ownerLicId)?.bindingVersion, 3);

      const postLogoutDash = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/account/dashboard', {
          headers: { Cookie: ownerCookie },
        }),
        baseEnv,
        mockCtx,
        { firestore: adapter, nowMsFn: () => fakeNowMs }
      );
      assert.equal(postLogoutDash.status, 401, 'Session must be invalidated after /api/account/license/logout');

      console.log('  ✓ Test 5: Account dashboard, CSRF, key reveal, atomic unbind, 24h cooldown & license logout verified.');
    }

    // -------------------------------------------------------------------------
    // TEST 6: Phase 1E Routes Are Active & Unknown Routes Return 404
    // -------------------------------------------------------------------------
    {
      const notFoundRes = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/unknown-endpoint', { method: 'GET' }),
        baseEnv,
        mockCtx,
        { firestore: adapter }
      );
      assert.equal(notFoundRes.status, 404);

      const fcmRegInvalidRes = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/licenses/fcm/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        }),
        baseEnv,
        mockCtx,
        { firestore: adapter }
      );
      assert.equal(fcmRegInvalidRes.status, 400);

      const unauthAdminRes = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/admin/licenses', { method: 'GET' }),
        baseEnv,
        mockCtx,
        { firestore: adapter }
      );
      assert.equal(unauthAdminRes.status, 401);

      const latestRes = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/releases/latest', { method: 'GET' }),
        baseEnv,
        mockCtx,
        { firestore: adapter }
      );
      assert.equal(latestRes.status, 200);

      console.log('  ✓ Test 6: Phase 1E routes are active and unknown routes stay 404.');
    }

    // -------------------------------------------------------------------------
    // TEST 7: Admin License Key Replacement (replace_key)
    // -------------------------------------------------------------------------
    {
      const adminToken = await createAdminToken(
        { email: 'admin@zoya.ai', name: 'Admin', role: 'admin' },
        baseEnv,
        fakeNowMs
      );
      const testLicId = 'lic_replace_test_001';
      const oldRawKey = 'ZOYA-OLD1-KEY1-TEST';
      const oldKeyHash = await workerHashLicenseKey(oldRawKey);
      const oldEncrypted = await workerEncryptLicenseKey(oldRawKey, testLicId, baseEnv);

      licensesCol.set(testLicId, {
        id: testLicId,
        keyHash: oldKeyHash,
        maskedKey: 'ZOYA-••••-••••-TEST',
        keyLastFour: 'TEST',
        encryptedKey: oldEncrypted,
        customerName: 'Legacy Customer',
        customerEmail: 'legacy@example.com',
        userSub: null,
        licenseType: 'Lifetime',
        status: 'active',
        createdBy: { email: 'admin@zoya.ai', name: 'Admin' },
        createdAt: new Date(fakeNowMs - 100_000).toISOString(),
        updatedAt: new Date(fakeNowMs - 100_000).toISOString(),
        activatedAt: new Date(fakeNowMs - 50_000).toISOString(),
        revokedAt: null,
        revokedBy: null,
        revokeReason: null,
        linkedDevice: {
          deviceId: 'device_legacy_123',
          deviceModel: 'Legacy Phone',
          androidVersion: '14',
          appVersion: '1.0.2',
          linkedAt: new Date(fakeNowMs - 50_000).toISOString(),
        },
        lastSeenAt: new Date(fakeNowMs - 10_000).toISOString(),
        validationCount: 5,
        bindingVersion: 1,
        lastUnboundAt: null,
        lastUserUnboundAt: null,
        unbindCount: 0,
        lastUnboundDeviceId: null,
        deviceFcmToken: null,
        deviceFcmTokenUpdatedAt: null,
        auditLog: [],
      });

      // 1. Without confirmation -> 400
      const replaceNoConfirm = await handleWorkerApiRequest(
        new Request(`https://zoyalive.workers.dev/api/admin/licenses/${testLicId}`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${adminToken}`,
            'Content-Type': 'application/json',
            Origin: 'https://zoyalive.workers.dev',
          },
          body: JSON.stringify({ action: 'replace_key', confirm: false }),
        }),
        baseEnv,
        mockCtx,
        { firestore: adapter, nowMsFn: () => fakeNowMs }
      );
      assert.equal(replaceNoConfirm.status, 400);

      // 2. With confirmation -> 200, old key invalidated, new key active, metadata/device binding preserved
      const replaceOk = await handleWorkerApiRequest(
        new Request(`https://zoyalive.workers.dev/api/admin/licenses/${testLicId}`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${adminToken}`,
            'Content-Type': 'application/json',
            Origin: 'https://zoyalive.workers.dev',
          },
          body: JSON.stringify({
            action: 'replace_key',
            confirm: true,
            reason: 'Replacing unrecoverable Vercel legacy key',
          }),
        }),
        baseEnv,
        mockCtx,
        { firestore: adapter, nowMsFn: () => fakeNowMs }
      );
      assert.equal(replaceOk.status, 200);
      const replaceJson = (await replaceOk.json()) as any;
      assert.equal(replaceJson.success, true);
      assert.ok(replaceJson.generatedKey);
      assert.equal(nodeLicenses.isValidLicenseKeyFormat(replaceJson.generatedKey), true);

      const updatedDoc = licensesCol.get(testLicId)!;
      assert.notEqual(updatedDoc.keyHash, oldKeyHash);
      assert.equal(updatedDoc.status, 'active');
      assert.equal(
        updatedDoc.linkedDevice?.deviceId,
        'device_legacy_123',
        'Device binding must be preserved'
      );
      assert.equal(updatedDoc.validationCount, 5, 'Validation count must be preserved');

      // Old key rejected
      const oldKeyVal = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/licenses/validate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            licenseKey: oldRawKey,
            deviceInfo: { deviceId: 'device_legacy_123', deviceModel: 'Legacy Phone' },
          }),
        }),
        baseEnv,
        mockCtx,
        { firestore: adapter, nowMsFn: () => fakeNowMs }
      );
      assert.ok(oldKeyVal.status === 403 || oldKeyVal.status === 404);

      // New key succeeds
      const newKeyVal = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/licenses/validate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            licenseKey: replaceJson.generatedKey,
            deviceInfo: { deviceId: 'device_legacy_123', deviceModel: 'Legacy Phone' },
          }),
        }),
        baseEnv,
        mockCtx,
        { firestore: adapter, nowMsFn: () => fakeNowMs }
      );
      assert.equal(newKeyVal.status, 200);
      assert.equal(((await newKeyVal.json()) as any).valid, true);

      console.log(
        '  ✓ Test 7: Admin license key replacement (replace_key), confirmation enforcement, old-key invalidation & device binding preservation verified.'
      );
    }

    // -------------------------------------------------------------------------
    // TEST 8: Device Unlink & Reactivation Flow
    // -------------------------------------------------------------------------
    {
      const testLicId = 'lic_unlink_reactivate_001';
      const rawKey = 'ZOYA-UNLK-RACT-TEST';
      const keyHash = await workerHashLicenseKey(rawKey);
      const encryptedKey = await workerEncryptLicenseKey(rawKey, testLicId, baseEnv);

      licensesCol.set(testLicId, {
        id: testLicId,
        keyHash,
        maskedKey: 'ZOYA-••••-••••-TEST',
        keyLastFour: 'TEST',
        encryptedKey,
        customerName: 'Unlink Tester',
        customerEmail: 'unlink-tester@zoyatest.internal',
        userSub: 'google_sub_unlink_tester',
        licenseType: 'Lifetime',
        status: 'unactivated',
        createdBy: { email: 'admin@zoya.ai', name: 'Admin' },
        createdAt: new Date(fakeNowMs - 100_000).toISOString(),
        updatedAt: new Date(fakeNowMs - 100_000).toISOString(),
        activatedAt: null,
        revokedAt: null,
        revokedBy: null,
        revokeReason: null,
        linkedDevice: null,
        lastSeenAt: null,
        validationCount: 0,
        bindingVersion: 1,
        lastUnboundAt: null,
        lastUserUnboundAt: null,
        unbindCount: 0,
        lastUnboundDeviceId: null,
        deviceFcmToken: null,
        deviceFcmTokenUpdatedAt: null,
        auditLog: [],
      });

      const devA = { deviceId: 'dev_alpha_111', deviceModel: 'Device Alpha', androidVersion: '15', appVersion: '2.9.0' };
      const devB = { deviceId: 'dev_beta_222', deviceModel: 'Device Beta', androidVersion: '15', appVersion: '2.9.0' };

      // 1. Activate on Dev A
      const actA1 = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/licenses/activate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ licenseKey: rawKey, deviceInfo: devA }),
        }),
        baseEnv,
        mockCtx,
        { firestore: adapter, nowMsFn: () => fakeNowMs }
      );
      assert.equal(actA1.status, 200);
      assert.equal(((await actA1.json()) as any).license.linkedDevice.deviceId, devA.deviceId);

      // 2. Unlink Dev A via user session cookie
      const userCookie = await seedAuthenticatedUserSession({
        collections,
        sessionSecret,
        userSub: 'google_sub_unlink_tester',
        email: 'unlink-tester@zoyatest.internal',
        emailVerified: true,
        name: 'Unlink Tester',
        nowMs: fakeNowMs,
      });

      const unbindRes = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/account/license/unbind', {
          method: 'POST',
          headers: {
            Cookie: userCookie,
            Origin: 'https://zoyalive.workers.dev',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({}),
        }),
        baseEnv,
        mockCtx,
        { firestore: adapter, nowMsFn: () => fakeNowMs }
      );
      assert.equal(unbindRes.status, 200);
      assert.equal(licensesCol.get(testLicId)?.linkedDevice, null);
      assert.equal(licensesCol.get(testLicId)?.lastUnboundDeviceId, devA.deviceId);

      // 3. Same device (Dev A) unlinks and reactivates successfully
      const reactivateA = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/licenses/activate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ licenseKey: rawKey, deviceInfo: devA }),
        }),
        baseEnv,
        mockCtx,
        { firestore: adapter, nowMsFn: () => fakeNowMs }
      );
      assert.equal(reactivateA.status, 200, 'Same device must be able to reactivate after unlinking');
      assert.equal(((await reactivateA.json()) as any).license.linkedDevice.deviceId, devA.deviceId);

      // Unlink Dev A again (note: within 24h cooldown, another unbind should be blocked with 429)
      const unbindA2 = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/account/license/unbind', {
          method: 'POST',
          headers: {
            Cookie: userCookie,
            Origin: 'https://zoyalive.workers.dev',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({}),
        }),
        baseEnv,
        mockCtx,
        { firestore: adapter, nowMsFn: () => fakeNowMs }
      );
      assert.equal(unbindA2.status, 429, '24-hour cooldown must block another self-unlink');
      assert.equal(((await unbindA2.json()) as any).code, 'UNBIND_COOLDOWN_ACTIVE');

      // Advance time past 24h cooldown
      fakeNowMs += 25 * 3600 * 1000;

      // Unlink Dev A successfully now
      const unbindA3 = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/account/license/unbind', {
          method: 'POST',
          headers: {
            Cookie: userCookie,
            Origin: 'https://zoyalive.workers.dev',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({}),
        }),
        baseEnv,
        mockCtx,
        { firestore: adapter, nowMsFn: () => fakeNowMs }
      );
      assert.equal(unbindA3.status, 200);

      // 4. Different device (Dev B) activates after unlink
      const activateB = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/licenses/activate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ licenseKey: rawKey, deviceInfo: devB }),
        }),
        baseEnv,
        mockCtx,
        { firestore: adapter, nowMsFn: () => fakeNowMs }
      );
      assert.equal(activateB.status, 200, 'Different device must activate successfully after unlinking');
      assert.equal(((await activateB.json()) as any).license.linkedDevice.deviceId, devB.deviceId);

      // 5. Old device (Dev A) cannot reclaim after another device (Dev B) has activated
      const oldReclaim = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/licenses/activate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ licenseKey: rawKey, deviceInfo: devA }),
        }),
        baseEnv,
        mockCtx,
        { firestore: adapter, nowMsFn: () => fakeNowMs }
      );
      assert.equal(oldReclaim.status, 403, 'Old device cannot reclaim once another device has activated');
      assert.equal(((await oldReclaim.json()) as any).code, 'DEVICE_MISMATCH');

      // 6. Concurrent activation cannot create multiple device bindings
      const testLicId2 = 'lic_concurrent_act_002';
      const rawKey2 = 'ZOYA-CONC-ACT2-TEST';
      const keyHash2 = await workerHashLicenseKey(rawKey2);
      const encryptedKey2 = await workerEncryptLicenseKey(rawKey2, testLicId2, baseEnv);

      licensesCol.set(testLicId2, {
        id: testLicId2,
        keyHash: keyHash2,
        maskedKey: 'ZOYA-••••-••••-TEST',
        keyLastFour: 'TEST',
        encryptedKey: encryptedKey2,
        customerName: 'Concurrent Tester',
        customerEmail: 'concurrent@zoyatest.internal',
        userSub: null,
        licenseType: 'Lifetime',
        status: 'unactivated',
        createdBy: { email: 'admin@zoya.ai', name: 'Admin' },
        createdAt: new Date(fakeNowMs - 100_000).toISOString(),
        updatedAt: new Date(fakeNowMs - 100_000).toISOString(),
        activatedAt: null,
        revokedAt: null,
        revokedBy: null,
        revokeReason: null,
        linkedDevice: null,
        lastSeenAt: null,
        validationCount: 0,
        bindingVersion: 1,
        lastUnboundAt: null,
        lastUserUnboundAt: null,
        unbindCount: 0,
        lastUnboundDeviceId: null,
        deviceFcmToken: null,
        deviceFcmTokenUpdatedAt: null,
        auditLog: [],
      });

      const devC = { deviceId: 'dev_gamma_333', deviceModel: 'Device Gamma' };
      const devD = { deviceId: 'dev_delta_444', deviceModel: 'Device Delta' };

      const [conc1, conc2] = await Promise.all([
        handleWorkerApiRequest(
          new Request('https://zoyalive.workers.dev/api/licenses/activate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ licenseKey: rawKey2, deviceInfo: devC }),
          }),
          baseEnv,
          mockCtx,
          { firestore: adapter, nowMsFn: () => fakeNowMs }
        ),
        handleWorkerApiRequest(
          new Request('https://zoyalive.workers.dev/api/licenses/activate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ licenseKey: rawKey2, deviceInfo: devD }),
          }),
          baseEnv,
          mockCtx,
          { firestore: adapter, nowMsFn: () => fakeNowMs }
        ),
      ]);

      const concStatuses = [conc1.status, conc2.status].sort((a, b) => a - b);
      assert.deepEqual(concStatuses, [200, 403], 'Concurrent activation must result in exactly one success (200) and one rejection (403)');
      const finalDoc = licensesCol.get(testLicId2)!;
      assert.ok(finalDoc.linkedDevice?.deviceId === devC.deviceId || finalDoc.linkedDevice?.deviceId === devD.deviceId);

      console.log('  ✓ Test 8: Same device reactivates after unlink, different device activation, old device rejection after another device binds, 24h cooldown unbind block vs activation, and concurrent activation safety verified.');
    }

    // -------------------------------------------------------------------------
    // TEST 9: Payment Review Flags Survive Normalization & All License Mutations
    // -------------------------------------------------------------------------
    {
      const reviewAtIso = new Date(fakeNowMs - 60_000).toISOString();
      const reviewReason = 'Cashfree refund initiated — manual review required';
      const refundAudit = {
        id: 'aud_refund_review_001',
        action: 'refund_review' as const,
        timestamp: reviewAtIso,
        actor: 'Cashfree Production (webhook)',
        details: 'Refund webhook received; license kept active pending admin review.',
      };
      const chargebackAudit = {
        id: 'aud_chargeback_review_001',
        action: 'chargeback_review' as const,
        timestamp: new Date(fakeNowMs - 30_000).toISOString(),
        actor: 'Cashfree Production (webhook)',
        details: 'Dispute webhook received; license kept active pending admin review.',
      };

      const testLicId = 'lic_payment_review_persist_001';
      const rawKey = 'ZOYA-REVW-FLGS-TEST';
      const keyHash = await workerHashLicenseKey(rawKey);
      const encryptedKey = await workerEncryptLicenseKey(rawKey, testLicId, baseEnv);

      const rawSeedDoc = {
        id: testLicId,
        keyHash,
        maskedKey: 'ZOYA-••••-••••-TEST',
        keyLastFour: 'TEST',
        encryptedKey,
        customerName: 'Review Persist Tester',
        customerEmail: 'review-persist@zoyatest.internal',
        userSub: 'google_sub_review_persist',
        licenseType: 'Lifetime' as const,
        status: 'unactivated' as const,
        createdBy: { email: 'admin@zoya.ai', name: 'Admin' },
        createdAt: new Date(fakeNowMs - 200_000).toISOString(),
        updatedAt: reviewAtIso,
        activatedAt: null,
        revokedAt: null,
        revokedBy: null,
        revokeReason: null,
        linkedDevice: null,
        lastSeenAt: null,
        validationCount: 0,
        bindingVersion: 1,
        lastUnboundAt: null,
        lastUserUnboundAt: null,
        unbindCount: 0,
        lastUnboundDeviceId: null,
        deviceFcmToken: null,
        deviceFcmTokenUpdatedAt: null,
        paymentReviewRequired: true,
        paymentReviewReason: `  ${reviewReason}  `,
        paymentReviewAt: `  ${reviewAtIso}  `,
        auditLog: [refundAudit, chargebackAudit],
      };

      // 1. Direct normalizeLicenseRecordOnRead preserves review flags and audit entries
      const normalized = normalizeLicenseRecordOnRead(rawSeedDoc, fakeNowMs);
      assert.equal(normalized.paymentReviewRequired, true);
      assert.equal(normalized.paymentReviewReason, reviewReason);
      assert.equal(normalized.paymentReviewAt, reviewAtIso);
      assert.deepEqual(
        normalized.auditLog.map((e) => e.action),
        ['refund_review', 'chargeback_review']
      );

      // Non-boolean malformed value must NOT coerce to true; legacy docs omit fields cleanly
      const malformed = normalizeLicenseRecordOnRead(
        { ...rawSeedDoc, paymentReviewRequired: 'true', paymentReviewReason: '', paymentReviewAt: '  ' },
        fakeNowMs
      );
      assert.equal(malformed.paymentReviewRequired, undefined);
      assert.equal(malformed.paymentReviewReason, null);
      assert.equal(malformed.paymentReviewAt, null);

      const legacyNormalized = normalizeLicenseRecordOnRead(
        {
          id: 'lic_legacy_no_review',
          keyHash,
          maskedKey: 'ZOYA-••••-••••-TEST',
          status: 'unactivated',
        },
        fakeNowMs
      );
      assert.equal('paymentReviewRequired' in legacyNormalized, false);
      assert.equal('paymentReviewReason' in legacyNormalized, false);
      assert.equal('paymentReviewAt' in legacyNormalized, false);

      // Seed document for end-to-end mutation checks
      licensesCol.set(testLicId, structuredClone(rawSeedDoc));

      const adminToken = await createAdminToken(
        { email: 'admin@zoya.ai', name: 'Admin Reviewer', role: 'admin' },
        baseEnv,
        fakeNowMs
      );

      const assertReviewFlagsPreserved = (doc: Record<string, any> | undefined, stage: string) => {
        assert.ok(doc, `${stage}: license doc must exist`);
        assert.equal(doc.paymentReviewRequired, true, `${stage}: paymentReviewRequired must stay true`);
        assert.equal(doc.paymentReviewReason, reviewReason, `${stage}: paymentReviewReason must survive`);
        assert.equal(doc.paymentReviewAt, reviewAtIso, `${stage}: paymentReviewAt must survive`);
        const actions = Array.isArray(doc.auditLog) ? doc.auditLog.map((e: any) => e.action) : [];
        assert.ok(actions.includes('refund_review'), `${stage}: refund_review audit entry must survive`);
        assert.ok(actions.includes('chargeback_review'), `${stage}: chargeback_review audit entry must survive`);
      };

      // 2. Admin list endpoint returns review flags + reason + timestamp
      const listRes = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/admin/licenses', {
          method: 'GET',
          headers: { Authorization: `Bearer ${adminToken}` },
        }),
        baseEnv,
        mockCtx,
        { firestore: adapter, nowMsFn: () => fakeNowMs }
      );
      assert.equal(listRes.status, 200);
      const listJson = (await listRes.json()) as { licenses: Array<Record<string, any>> };
      const listedLic = listJson.licenses.find((item) => item.id === testLicId);
      assertReviewFlagsPreserved(listedLic, 'GET /api/admin/licenses');

      // 3. Android activation preserves review flags and does not auto-revoke
      const actRes = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/licenses/activate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            licenseKey: rawKey,
            deviceInfo: {
              deviceId: 'dev_review_android_01',
              deviceModel: 'Pixel 9 Review',
              androidVersion: '15',
              appVersion: '2.9.0',
            },
          }),
        }),
        baseEnv,
        mockCtx,
        { firestore: adapter, nowMsFn: () => fakeNowMs }
      );
      assert.equal(actRes.status, 200);
      assert.equal(licensesCol.get(testLicId)?.status, 'active');
      assertReviewFlagsPreserved(licensesCol.get(testLicId), 'Android activation');

      // 4. Admin device rebind preserves review flags
      const rebindRes = await handleWorkerApiRequest(
        new Request(`https://zoyalive.workers.dev/api/admin/licenses/${testLicId}`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${adminToken}`,
            'Content-Type': 'application/json',
            Origin: 'https://zoyalive.workers.dev',
          },
          body: JSON.stringify({
            action: 'rebind',
            confirm: true,
            reason: 'Customer switched phone during payment review',
          }),
        }),
        baseEnv,
        mockCtx,
        { firestore: adapter, nowMsFn: () => fakeNowMs }
      );
      assert.equal(rebindRes.status, 200);
      assert.equal(licensesCol.get(testLicId)?.status, 'unactivated');
      assertReviewFlagsPreserved(licensesCol.get(testLicId), 'Admin device rebind');

      // 5. Admin revoke preserves review flags and audit entries
      const revokeRes = await handleWorkerApiRequest(
        new Request(`https://zoyalive.workers.dev/api/admin/licenses/${testLicId}`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${adminToken}`,
            'Content-Type': 'application/json',
            Origin: 'https://zoyalive.workers.dev',
          },
          body: JSON.stringify({
            action: 'revoke',
            confirm: true,
            reason: 'Confirmed refund after manual admin review',
          }),
        }),
        baseEnv,
        mockCtx,
        { firestore: adapter, nowMsFn: () => fakeNowMs }
      );
      assert.equal(revokeRes.status, 200);
      assert.equal(licensesCol.get(testLicId)?.status, 'revoked');
      assertReviewFlagsPreserved(licensesCol.get(testLicId), 'Admin revoke');

      console.log(
        '  ✓ Test 9: Payment review flags & refund_review/chargeback_review audit entries survive normalization, admin list, Android activation, device rebind, and revoke.'
      );
    }

    console.log('\nAll Phase 1D Account & License Worker tests passed!');
  } finally {
    if (savedNodeEncSecret === undefined) delete process.env.LICENSE_KEY_ENCRYPTION_SECRET;
    else process.env.LICENSE_KEY_ENCRYPTION_SECRET = savedNodeEncSecret;

    if (savedNodeEs256Key === undefined) delete process.env.ENTITLEMENT_ES256_PRIVATE_KEY;
    else process.env.ENTITLEMENT_ES256_PRIVATE_KEY = savedNodeEs256Key;

    if (savedNodeEs256Kid === undefined) delete process.env.ENTITLEMENT_ES256_KEY_ID;
    else process.env.ENTITLEMENT_ES256_KEY_ID = savedNodeEs256Kid;

    if (savedNodeEs256Add === undefined) delete process.env.ENTITLEMENT_ES256_ADDITIONAL_PUBLIC_JWKS;
    else process.env.ENTITLEMENT_ES256_ADDITIONAL_PUBLIC_JWKS = savedNodeEs256Add;
  }
}

runTests().catch((err) => {
  console.error('Phase 1D Worker License Tests FAILED:', err);
  process.exit(1);
});
