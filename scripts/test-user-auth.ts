import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  setServerFirestoreTestAdapter,
  type ServerFirestoreAdapter,
  type ServerDocSnapshot,
  type ServerFirestoreTransaction,
} from '../server/firebase';
import {
  createLifetimeLicense,
  clearLicenseInMemoryCache,
  revokeLicense,
  setUseInMemoryStoreForTesting,
} from '../server/licenses';
import {
  setGoogleJwksProviderForTests,
  verifyGoogleIdToken,
  upsertGoogleUser,
  createUserSession,
  USER_SESSION_COOKIE_NAME,
  OAUTH_TX_COOKIE_NAME,
  type JwkKey,
} from '../server/userAuth';
import { handleApiRequest } from '../server/apiHandler';
import {
  setLicenseFcmSenderForTesting,
  type LicenseFcmTransportPayload,
} from '../server/fcm';
import { resetRateLimits } from '../server/rateLimit';

// ------------------------------------------------------------
// In-Memory Firestore Test Adapter
// ------------------------------------------------------------
function createInMemoryFirestoreAdapter(): {
  adapter: ServerFirestoreAdapter;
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

  const adapter: ServerFirestoreAdapter = {
    backendType: 'test-mock',
    projectId: 'zoya-updates-test',
    databaseId: '(default)',
    async getCollectionDocs(collectionName) {
      return Array.from(getCol(collectionName).entries()).map(([id, data]) => ({
        id,
        data: structuredClone(data),
      }));
    },
    async getDocumentById(collectionName, docId): Promise<ServerDocSnapshot> {
      const data = getCol(collectionName).get(docId);
      return {
        exists: Boolean(data),
        id: docId,
        data: data ? structuredClone(data) : undefined,
      };
    },
    async queryDocumentsEq(collectionName, field, value, maxResults = 10) {
      const matches: Array<{ id: string; data: Record<string, any> }> = [];
      for (const [id, data] of getCol(collectionName).entries()) {
        if (data[field] === value) {
          matches.push({ id, data: structuredClone(data) });
          if (matches.length >= maxResults) break;
        }
      }
      return matches;
    },
    async setDocumentById(collectionName, docId, data, options) {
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
    async runTransaction<T>(fn: (tx: ServerFirestoreTransaction) => Promise<T>) {
      const tx: ServerFirestoreTransaction = {
        async get(collectionName, docId) {
          return adapter.getDocumentById(collectionName, docId);
        },
        set(collectionName, docId, data, options) {
          const col = getCol(collectionName);
          if (options?.merge) {
            const prev = col.get(docId) || {};
            col.set(docId, { ...prev, ...structuredClone(data) });
          } else {
            col.set(docId, structuredClone(data));
          }
        },
      };
      return fn(tx);
    },
  };

  return { adapter, collections };
}

// ------------------------------------------------------------
// Mock HTTP Request/Response Helper
// ------------------------------------------------------------
interface MockResponseResult {
  statusCode: number;
  headers: Record<string, string | string[]>;
  bodyText: string;
  json: any;
  setCookies: string[];
}

async function invokeApi(options: {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: unknown;
}): Promise<MockResponseResult> {
  const req = new EventEmitter() as any;
  req.method = options.method;
  req.url = options.url;
  req.headers = {
    host: 'zoyalive.vercel.app',
    'x-forwarded-proto': 'https',
    ...(options.headers || {}),
  };
  req.socket = { remoteAddress: '127.0.0.1' };
  if (options.body !== undefined) {
    req.body = options.body;
  } else {
    req.readableEnded = true;
  }

  const headerMap = new Map<string, string | string[]>();
  let bodyText = '';

  const res: any = {
    statusCode: 200,
    writableEnded: false,
    headersSent: false,
    setHeader(name: string, value: string | string[]) {
      headerMap.set(name.toLowerCase(), value);
    },
    getHeader(name: string) {
      return headerMap.get(name.toLowerCase());
    },
    end(chunk?: string | Buffer) {
      if (chunk) {
        bodyText += Buffer.isBuffer(chunk) ? chunk.toString('utf-8') : String(chunk);
      }
      this.writableEnded = true;
      this.headersSent = true;
    },
  };

  await handleApiRequest(req as IncomingMessage, res as ServerResponse);

  const headers: Record<string, string | string[]> = {};
  for (const [k, v] of headerMap.entries()) {
    headers[k] = v;
  }

  const rawSetCookie = headers['set-cookie'];
  const setCookies = Array.isArray(rawSetCookie)
    ? rawSetCookie
    : typeof rawSetCookie === 'string'
      ? [rawSetCookie]
      : [];

  let json: any = null;
  try {
    json = bodyText ? JSON.parse(bodyText) : null;
  } catch {
    json = null;
  }

  return {
    statusCode: res.statusCode,
    headers,
    bodyText,
    json,
    setCookies,
  };
}

function signTestRs256Jwt(
  privateKey: crypto.KeyObject,
  header: Record<string, unknown>,
  payload: Record<string, unknown>
): string {
  const headerB64 = Buffer.from(JSON.stringify(header)).toString('base64url');
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'utf-8');
  const sig = crypto.sign('RSA-SHA256', signingInput, privateKey).toString('base64url');
  return `${headerB64}.${payloadB64}.${sig}`;
}

async function runTests() {
  console.log('Running Stage 1 & 2 Google OAuth, Session & Account Dashboard Security Tests...\n');

  const { adapter, collections } = createInMemoryFirestoreAdapter();
  setServerFirestoreTestAdapter(adapter);
  setUseInMemoryStoreForTesting(false);
  clearLicenseInMemoryCache();

  // Save original env
  const origEnv = {
    GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET,
    GOOGLE_REDIRECT_URI: process.env.GOOGLE_REDIRECT_URI,
    SESSION_SECRET: process.env.SESSION_SECRET,
    LICENSE_KEY_ENCRYPTION_SECRET: process.env.LICENSE_KEY_ENCRYPTION_SECRET,
    ADMIN_JWT_SECRET: process.env.ADMIN_JWT_SECRET,
    ENTITLEMENT_ES256_PRIVATE_KEY: process.env.ENTITLEMENT_ES256_PRIVATE_KEY,
    ENTITLEMENT_ES256_KEY_ID: process.env.ENTITLEMENT_ES256_KEY_ID,
    ENTITLEMENT_ES256_ADDITIONAL_PUBLIC_JWKS: process.env.ENTITLEMENT_ES256_ADDITIONAL_PUBLIC_JWKS,
  };

  try {
    // 1. Fail-closed when OAuth env vars are not configured
    delete process.env.GOOGLE_CLIENT_ID;
    delete process.env.GOOGLE_CLIENT_SECRET;
    delete process.env.SESSION_SECRET;

    const unconfiguredStart = await invokeApi({
      method: 'GET',
      url: '/api/auth/google/start?format=json',
    });
    assert.equal(unconfiguredStart.statusCode, 503);
    assert.equal(unconfiguredStart.json.code, 'OAUTH_NOT_CONFIGURED');
    assert.equal(unconfiguredStart.headers['access-control-allow-origin'], undefined);
    console.log('PASS 1: OAuth start fails closed (503 OAUTH_NOT_CONFIGURED) without env vars and no wildcard CORS.');

    // Configure test OAuth & encryption secrets
    process.env.GOOGLE_CLIENT_ID = 'test-google-client-id.apps.googleusercontent.com';
    process.env.GOOGLE_CLIENT_SECRET = 'test-google-client-secret-value';
    process.env.GOOGLE_REDIRECT_URI = 'https://zoyalive.vercel.app/api/auth/google/callback';
    process.env.SESSION_SECRET = crypto.randomBytes(32).toString('hex');
    process.env.LICENSE_KEY_ENCRYPTION_SECRET = crypto.randomBytes(32).toString('hex');
    process.env.ADMIN_JWT_SECRET = crypto.randomBytes(32).toString('hex');
    const ephemeralEcPair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    process.env.ENTITLEMENT_ES256_PRIVATE_KEY = ephemeralEcPair.privateKey
      .export({ type: 'pkcs8', format: 'pem' })
      .toString();
    process.env.ENTITLEMENT_ES256_KEY_ID = 'zoya-es256-test-user-auth';
    delete process.env.ENTITLEMENT_ES256_ADDITIONAL_PUBLIC_JWKS;

    // 2. OAuth start generates PKCE, state, nonce and sets HttpOnly Secure cookie
    const startRes = await invokeApi({
      method: 'GET',
      url: '/api/auth/google/start?mode=redirect&format=json',
    });
    assert.equal(startRes.statusCode, 200);
    assert.equal(startRes.json.success, true);
    const authUrl = new URL(startRes.json.authorizationUrl);
    assert.equal(authUrl.origin, 'https://accounts.google.com');
    assert.equal(authUrl.searchParams.get('client_id'), process.env.GOOGLE_CLIENT_ID);
    assert.equal(authUrl.searchParams.get('response_type'), 'code');
    assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
    assert.ok((authUrl.searchParams.get('code_challenge') || '').length >= 32);
    assert.ok((authUrl.searchParams.get('state') || '').length >= 32);
    assert.ok((authUrl.searchParams.get('nonce') || '').length >= 32);
    const txCookie = startRes.setCookies.find((c) => c.startsWith(`${OAUTH_TX_COOKIE_NAME}=`));
    assert.ok(txCookie, 'Expected zoya_oauth_tx Set-Cookie header');
    assert.ok(txCookie.includes('HttpOnly'));
    assert.ok(txCookie.includes('Secure'));
    console.log('PASS 2: OAuth start emits official Google URL with PKCE S256, state, nonce & HttpOnly Secure cookie.');

    // 3. OAuth callback rejects mismatched CSRF state and clears tx cookie
    const txCookiePair = txCookie.split(';')[0];
    const badStateRes = await invokeApi({
      method: 'GET',
      url: '/api/auth/google/callback?code=fake_code&state=tampered_state',
      headers: { cookie: txCookiePair },
    });
    assert.equal(badStateRes.statusCode, 302);
    assert.equal(badStateRes.headers['location'], '/?auth_error=invalid_state');
    assert.ok(
      badStateRes.setCookies.some((c) => c.startsWith(`${OAUTH_TX_COOKIE_NAME}=`) && c.includes('Max-Age=0'))
    );
    console.log('PASS 3: OAuth callback rejects mismatched CSRF state and immediately clears tx cookie.');

    // 4. OAuth callback handles user cancellation safely
    const cancelledRes = await invokeApi({
      method: 'GET',
      url: '/api/auth/google/callback?error=access_denied',
      headers: { cookie: txCookiePair },
    });
    assert.equal(cancelledRes.statusCode, 302);
    assert.equal(cancelledRes.headers['location'], '/?auth_error=access_denied');
    console.log('PASS 4: OAuth callback handles Google access_denied cancellation cleanly.');

    // 5. Cryptographic OIDC ID token verification (RS256 via JWKS)
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = {
      ...(publicKey.export({ format: 'jwk' }) as JwkKey),
      kid: 'test-google-kid-1',
      alg: 'RS256',
      use: 'sig',
    };
    setGoogleJwksProviderForTests(async () => [jwk]);

    const nowSec = Math.floor(Date.now() / 1000);
    const validNonce = 'expected_test_nonce_12345';
    const baseClaims = {
      iss: 'https://accounts.google.com',
      aud: process.env.GOOGLE_CLIENT_ID,
      sub: '108294827162534192837',
      email: 'alice@example.com',
      email_verified: true,
      name: 'Alice Zoya',
      picture: 'https://lh3.googleusercontent.com/a/example-photo',
      nonce: validNonce,
      iat: nowSec - 10,
      exp: nowSec + 3600,
    };

    const validToken = signTestRs256Jwt(privateKey, { alg: 'RS256', kid: 'test-google-kid-1', typ: 'JWT' }, baseClaims);
    const verified = await verifyGoogleIdToken(validToken, process.env.GOOGLE_CLIENT_ID, validNonce);
    assert.equal(verified.sub, baseClaims.sub);
    assert.equal(verified.email, 'alice@example.com');
    assert.equal(verified.emailVerified, true);

    // Reject expired token
    const expiredToken = signTestRs256Jwt(
      privateKey,
      { alg: 'RS256', kid: 'test-google-kid-1' },
      { ...baseClaims, exp: nowSec - 120 }
    );
    await assert.rejects(() => verifyGoogleIdToken(expiredToken, process.env.GOOGLE_CLIENT_ID!, validNonce), /expired/i);

    // Reject wrong audience
    const wrongAudToken = signTestRs256Jwt(
      privateKey,
      { alg: 'RS256', kid: 'test-google-kid-1' },
      { ...baseClaims, aud: 'other-client-id.apps.googleusercontent.com' }
    );
    await assert.rejects(() => verifyGoogleIdToken(wrongAudToken, process.env.GOOGLE_CLIENT_ID!, validNonce), /audience/i);

    // Reject wrong issuer
    const wrongIssToken = signTestRs256Jwt(
      privateKey,
      { alg: 'RS256', kid: 'test-google-kid-1' },
      { ...baseClaims, iss: 'https://evil.example.com' }
    );
    await assert.rejects(() => verifyGoogleIdToken(wrongIssToken, process.env.GOOGLE_CLIENT_ID!, validNonce), /issuer/i);

    // Reject wrong nonce
    await assert.rejects(() => verifyGoogleIdToken(validToken, process.env.GOOGLE_CLIENT_ID!, 'wrong_nonce'), /nonce/i);

    // Reject unverified email
    const unverifiedEmailToken = signTestRs256Jwt(
      privateKey,
      { alg: 'RS256', kid: 'test-google-kid-1' },
      { ...baseClaims, email_verified: false }
    );
    await assert.rejects(
      () => verifyGoogleIdToken(unverifiedEmailToken, process.env.GOOGLE_CLIENT_ID!, validNonce),
      /not verified/i
    );

    // Reject tampered signature
    const tamperedParts = validToken.split('.');
    tamperedParts[2] = tamperedParts[2].slice(0, -4) + 'AAAA';
    await assert.rejects(
      () => verifyGoogleIdToken(tamperedParts.join('.'), process.env.GOOGLE_CLIENT_ID!, validNonce),
      /signature/i
    );
    console.log('PASS 5: OIDC RS256 ID token verification validates signature, iss, aud, exp, nonce & email_verified.');

    // 6. User upsert uniqueness by immutable Google sub
    const userFirst = await upsertGoogleUser(verified);
    await new Promise((r) => setTimeout(r, 15));
    const userSecond = await upsertGoogleUser({ ...verified, name: 'Alice Updated' });
    assert.equal(userSecond.createdAt, userFirst.createdAt);
    assert.equal(userSecond.name, 'Alice Updated');
    assert.equal(collections.get('users')?.size, 1);
    console.log('PASS 6: User persistence enforces unique Google sub with zero duplicates and preserves createdAt.');

    // 7. Create server-managed session & test unauthenticated vs authenticated dashboard access
    const unauthDash = await invokeApi({ method: 'GET', url: '/api/account/dashboard' });
    assert.equal(unauthDash.statusCode, 401);
    assert.equal(unauthDash.json.code, 'UNAUTHENTICATED');

    const fakeReq = { headers: { 'user-agent': 'ZoyaTestRunner/1.0' } } as unknown as IncomingMessage;
    const { signedCookie: aliceCookieVal } = await createUserSession(
      userSecond,
      fakeReq,
      process.env.SESSION_SECRET!
    );
    const aliceCookieHeader = `${USER_SESSION_COOKIE_NAME}=${aliceCookieVal}`;

    // Create licenses for Alice and Bob via admin flow to test strict ownership isolation
    const adminUser = { email: 'admin@zoya.ai', name: 'Admin', role: 'admin' as const };
    const aliceLic = await createLifetimeLicense(
      { customerName: 'Alice Updated', customerEmail: 'alice@example.com', licenseType: 'Lifetime' },
      adminUser
    );
    assert.equal(aliceLic.success, true);

    const bobLic = await createLifetimeLicense(
      { customerName: 'Bob Other', customerEmail: 'bob@example.com', licenseType: 'Lifetime' },
      adminUser
    );
    assert.equal(bobLic.success, true);

    const sessionRes = await invokeApi({
      method: 'GET',
      url: '/api/auth/session',
      headers: { cookie: aliceCookieHeader },
    });
    assert.equal(sessionRes.statusCode, 200);
    assert.equal(sessionRes.json.authenticated, true);
    assert.equal(sessionRes.json.user.id, verified.sub);
    assert.ok(String(sessionRes.headers['cache-control']).includes('no-store'));

    const aliceDash = await invokeApi({
      method: 'GET',
      url: '/api/account/dashboard',
      headers: { cookie: aliceCookieHeader },
    });
    assert.equal(aliceDash.statusCode, 200);
    assert.equal(aliceDash.json.licenseSummary.hasLicense, true);
    assert.equal(aliceDash.json.licenseSummary.license.id, aliceLic.success ? aliceLic.license.id : '');
    assert.equal((aliceDash.json.licenseSummary.license as any).encryptedKey, undefined);
    assert.equal((aliceDash.json.licenseSummary.license as any).keyHash, undefined);
    assert.equal(aliceDash.headers['access-control-allow-origin'], undefined);
    console.log('PASS 7: Protected dashboard blocks unauthenticated requests (401) and returns only authenticated owner data.');

    // 8. Owner can reveal own key, CANNOT reveal another user's license key
    const revealOwn = await invokeApi({
      method: 'POST',
      url: '/api/account/license/reveal',
      headers: {
        cookie: aliceCookieHeader,
        origin: 'https://zoyalive.vercel.app',
      },
      body: { licenseId: aliceLic.success ? aliceLic.license.id : '' },
    });
    assert.equal(revealOwn.statusCode, 200);
    assert.equal(revealOwn.json.licenseKey, aliceLic.success ? aliceLic.generatedKey : '');

    const revealBob = await invokeApi({
      method: 'POST',
      url: '/api/account/license/reveal',
      headers: {
        cookie: aliceCookieHeader,
        origin: 'https://zoyalive.vercel.app',
      },
      body: { licenseId: bobLic.success ? bobLic.license.id : '' },
    });
    assert.equal(revealBob.statusCode, 403);
    assert.equal(revealBob.json.code, 'UNAUTHORIZED');
    console.log('PASS 8: Strict license isolation allows owner key reveal and blocks cross-user access (403).');

    // 9. User with no license sees honest "not_purchased" state
    const charlieUser = await upsertGoogleUser({
      sub: '999888777666555444333',
      email: 'charlie@example.com',
      emailVerified: true,
      name: 'Charlie NoLicense',
      picture: null,
    });
    const { signedCookie: charlieCookieVal } = await createUserSession(
      charlieUser,
      fakeReq,
      process.env.SESSION_SECRET!
    );
    const charlieDash = await invokeApi({
      method: 'GET',
      url: '/api/account/dashboard',
      headers: { cookie: `${USER_SESSION_COOKIE_NAME}=${charlieCookieVal}` },
    });
    assert.equal(charlieDash.statusCode, 200);
    assert.equal(charlieDash.json.licenseSummary.status, 'not_purchased');
    assert.equal(charlieDash.json.licenseSummary.hasLicense, false);
    assert.equal(charlieDash.json.licenseSummary.license, null);
    console.log('PASS 9: Users without a linked license receive clean "not_purchased" status without fabricated keys.');

    // 10. Logout CSRF protection + server-side session invalidation
    const csrfLogout = await invokeApi({
      method: 'POST',
      url: '/api/auth/logout',
      headers: {
        cookie: aliceCookieHeader,
        origin: 'https://evil-attacker.example',
      },
    });
    assert.equal(csrfLogout.statusCode, 403);
    assert.equal(csrfLogout.json.code, 'CSRF_ORIGIN_MISMATCH');

    const realLogout = await invokeApi({
      method: 'POST',
      url: '/api/auth/logout',
      headers: {
        cookie: aliceCookieHeader,
        origin: 'https://zoyalive.vercel.app',
      },
    });
    assert.equal(realLogout.statusCode, 200);
    assert.ok(
      realLogout.setCookies.some((c) => c.startsWith(`${USER_SESSION_COOKIE_NAME}=`) && c.includes('Max-Age=0'))
    );

    // Replaying old session cookie after logout must fail with 401
    const replayDash = await invokeApi({
      method: 'GET',
      url: '/api/account/dashboard',
      headers: { cookie: aliceCookieHeader },
    });
    assert.equal(replayDash.statusCode, 401);
    console.log('PASS 10: Logout enforces same-origin CSRF protection, invalidates Firestore session & blocks cookie replay.');

    // 11. User Self-Service Device Unlink API (POST /api/account/license/unbind) — Ownership, CSRF, Concurrency, Cooldown & New Phone Activation
    const { signedCookie: aliceFreshCookieVal } = await createUserSession(
      userSecond,
      fakeReq,
      process.env.SESSION_SECRET!
    );
    let aliceFreshCookie = `${USER_SESSION_COOKIE_NAME}=${aliceFreshCookieVal}`;
    const aliceLicId = aliceLic.success ? aliceLic.license.id : '';
    const aliceLicKey = aliceLic.success ? aliceLic.generatedKey : '';
    const bobLicId = bobLic.success ? bobLic.license.id : '';

    // 11a. Unauthenticated request rejected (401)
    const unauthUnbind = await invokeApi({
      method: 'POST',
      url: '/api/account/license/unbind',
      headers: { origin: 'https://zoyalive.vercel.app' },
      body: {},
    });
    assert.equal(unauthUnbind.statusCode, 401);
    assert.equal(unauthUnbind.json.code, 'UNAUTHENTICATED');

    // 11b. Cross-origin CSRF rejected (403)
    const csrfUnbind = await invokeApi({
      method: 'POST',
      url: '/api/account/license/unbind',
      headers: {
        cookie: aliceFreshCookie,
        origin: 'https://evil-attacker.example',
      },
      body: {},
    });
    assert.equal(csrfUnbind.statusCode, 403);
    assert.equal(csrfUnbind.json.code, 'CSRF_ORIGIN_MISMATCH');

    // 11b-bis. Reject client-supplied deviceId / deviceInfo / linkedDevice / deviceModel (400 INVALID_REQUEST)
    const clientSuppliedDeviceIdUnbind = await invokeApi({
      method: 'POST',
      url: '/api/account/license/unbind',
      headers: {
        cookie: aliceFreshCookie,
        origin: 'https://zoyalive.vercel.app',
      },
      body: { deviceId: 'android_client_supplied_fake_001' },
    });
    assert.equal(clientSuppliedDeviceIdUnbind.statusCode, 400);
    assert.equal(clientSuppliedDeviceIdUnbind.json.code, 'INVALID_REQUEST');

    // 11c. Unbound license cannot be unlinked (400 LICENSE_NOT_BOUND)
    const unactivatedUnbind = await invokeApi({
      method: 'POST',
      url: '/api/account/license/unbind',
      headers: {
        cookie: aliceFreshCookie,
        origin: 'https://zoyalive.vercel.app',
      },
      body: {},
    });
    assert.equal(unactivatedUnbind.statusCode, 400);
    assert.equal(unactivatedUnbind.json.code, 'LICENSE_NOT_BOUND');

    // Activate Alice's license on Phone 1 and Bob's license on Bob's Phone
    const alicePhone1 = {
      deviceId: 'android_alice_phone_one_001',
      deviceModel: 'Google Pixel 8',
      androidVersion: 'Android 14',
      appVersion: '2.6.0',
    };
    const alicePhone2 = {
      deviceId: 'android_alice_phone_two_002',
      deviceModel: 'Samsung Galaxy S25',
      androidVersion: 'Android 15',
      appVersion: '2.6.0',
    };
    const bobPhone = {
      deviceId: 'android_bob_phone_one_009',
      deviceModel: 'OnePlus 12',
      androidVersion: 'Android 14',
      appVersion: '2.6.0',
    };

    const actAlice1 = await invokeApi({
      method: 'POST',
      url: '/api/licenses/activate',
      body: { licenseKey: aliceLicKey, deviceInfo: alicePhone1 },
    });
    assert.equal(actAlice1.statusCode, 200);

    const actBob = await invokeApi({
      method: 'POST',
      url: '/api/licenses/activate',
      body: { licenseKey: bobLic.success ? bobLic.generatedKey : '', deviceInfo: bobPhone },
    });
    assert.equal(actBob.statusCode, 200);

    // 11d. Another account cannot unlink Bob's license or pass an arbitrary licenseId (403 UNAUTHORIZED)
    const crossUserUnbind = await invokeApi({
      method: 'POST',
      url: '/api/account/license/unbind',
      headers: {
        cookie: aliceFreshCookie,
        origin: 'https://zoyalive.vercel.app',
      },
      body: { licenseId: bobLicId },
    });
    assert.equal(crossUserUnbind.statusCode, 403);
    assert.equal(crossUserUnbind.json.code, 'UNAUTHORIZED');

    const arbitraryIdUnbind = await invokeApi({
      method: 'POST',
      url: '/api/account/license/unbind',
      headers: {
        cookie: aliceFreshCookie,
        origin: 'https://zoyalive.vercel.app',
      },
      body: { licenseId: 'lic_arbitrary_nonexistent_999' },
    });
    assert.equal(arbitraryIdUnbind.statusCode, 403);
    assert.equal(arbitraryIdUnbind.json.code, 'UNAUTHORIZED');

    // Confirm Bob's license was NOT altered
    const bobRawDoc = collections.get('licenses')?.get(bobLicId);
    assert.equal(bobRawDoc?.status, 'active');
    assert.equal(bobRawDoc?.linkedDevice?.deviceId, bobPhone.deviceId);

    const vercelConfig = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'vercel.json'), 'utf-8'));
    assert.ok(
      (vercelConfig.rewrites as Array<{ source: string; destination: string }>).some(
        (r) =>
          r.source === '/api/account/license/unbind' &&
          r.destination === '/api/auth?__route=/api/account/license/unbind'
      ),
      'vercel.json must rewrite /api/account/license/unbind to /api/auth'
    );

    // 11e. Owner unlinks own bound device via HTTP POST /api/account/license/unbind (and concurrent duplicate request cannot corrupt binding state)
    const aliceDocBeforeUnbind = JSON.parse(
      JSON.stringify(collections.get('licenses')?.get(aliceLicId))
    );
    const [concurrentUnbindA, concurrentUnbindB] = await Promise.all([
      invokeApi({
        method: 'POST',
        url: '/api/auth?__route=/api/account/license/unbind',
        headers: {
          cookie: aliceFreshCookie,
          origin: 'https://zoyalive.vercel.app',
        },
        body: {},
      }),
      invokeApi({
        method: 'POST',
        url: '/api/account/license/unbind',
        headers: {
          cookie: aliceFreshCookie,
          origin: 'https://zoyalive.vercel.app',
        },
        body: {},
      }),
    ]);

    const statusCodes = [concurrentUnbindA.statusCode, concurrentUnbindB.statusCode].sort();
    assert.deepEqual(
      statusCodes,
      [200, 400],
      'Concurrent unlink requests must result in exactly one 200 OK and one 400 LICENSE_NOT_BOUND'
    );
    const winningUnbind =
      concurrentUnbindA.statusCode === 200 ? concurrentUnbindA : concurrentUnbindB;
    const losingUnbind =
      concurrentUnbindA.statusCode === 200 ? concurrentUnbindB : concurrentUnbindA;

    assert.equal(winningUnbind.json.success, true);
    assert.equal(winningUnbind.json.licenseSummary.status, 'unactivated');
    assert.equal(winningUnbind.json.licenseSummary.hasLicense, true);
    assert.equal(winningUnbind.json.licenseSummary.license.licenseType, 'Lifetime');
    assert.equal(winningUnbind.json.licenseSummary.license.linkedDevice, null);
    assert.equal(winningUnbind.json.licenseSummary.license.canUnbindDevice, false);
    assert.ok(
      typeof winningUnbind.json.licenseSummary.license.lastUserUnboundAt === 'string' &&
        Number.isFinite(Date.parse(winningUnbind.json.licenseSummary.license.lastUserUnboundAt)),
      'Unbind response must include authoritative server lastUserUnboundAt ISO timestamp'
    );
    assert.ok(winningUnbind.json.licenseSummary.license.nextUnbindAvailableAt);
    assert.equal(
      Date.parse(winningUnbind.json.licenseSummary.license.nextUnbindAvailableAt) -
        Date.parse(winningUnbind.json.licenseSummary.license.lastUserUnboundAt),
      24 * 60 * 60 * 1000,
      'nextUnbindAvailableAt must be exactly 24 hours after lastUserUnboundAt'
    );
    assert.equal((winningUnbind.json.licenseSummary.license as any)?.keyHash, undefined);
    assert.equal((winningUnbind.json.licenseSummary.license as any)?.encryptedKey, undefined);
    assert.equal((winningUnbind.json.licenseSummary.license as any)?.auditLog, undefined);
    assert.equal(JSON.stringify(winningUnbind.json).includes(alicePhone1.deviceId), false);
    assert.equal(JSON.stringify(winningUnbind.json).includes(aliceLicKey), false);
    assert.equal(losingUnbind.statusCode, 400);
    assert.equal(losingUnbind.json.code, 'LICENSE_NOT_BOUND');

    // Confirm Unbound license cannot be unlinked again via HTTP
    const secondUnboundAttempt = await invokeApi({
      method: 'POST',
      url: '/api/account/license/unbind',
      headers: {
        cookie: aliceFreshCookie,
        origin: 'https://zoyalive.vercel.app',
      },
      body: {},
    });
    assert.equal(secondUnboundAttempt.statusCode, 400);
    assert.equal(secondUnboundAttempt.json.code, 'LICENSE_NOT_BOUND');

    // Confirm Firestore state: Lifetime entitlement, keyHash, encryptedKey, original activatedAt & previous audit history preserved; bindingVersion & unbindCount incremented by 1; lastUnboundDeviceId recorded
    const aliceDocAfterUnbind = collections.get('licenses')?.get(aliceLicId);
    assert.equal(aliceDocAfterUnbind?.userSub, userSecond.googleSub);
    assert.equal(aliceDocAfterUnbind?.customerEmail, 'alice@example.com');
    assert.equal(aliceDocAfterUnbind?.licenseType, 'Lifetime');
    assert.equal(aliceDocAfterUnbind?.status, 'unactivated');
    assert.equal(aliceDocAfterUnbind?.linkedDevice, null);
    assert.equal(aliceDocAfterUnbind?.keyHash, aliceDocBeforeUnbind.keyHash);
    assert.equal(aliceDocAfterUnbind?.encryptedKey, aliceDocBeforeUnbind.encryptedKey);
    assert.equal(aliceDocAfterUnbind?.maskedKey, aliceDocBeforeUnbind.maskedKey);
    assert.equal(aliceDocAfterUnbind?.activatedAt, aliceDocBeforeUnbind.activatedAt);
    assert.equal(aliceDocAfterUnbind?.lastUnboundDeviceId, alicePhone1.deviceId);
    assert.equal(
      aliceDocAfterUnbind?.lastUserUnboundAt,
      winningUnbind.json.licenseSummary.license.lastUserUnboundAt
    );
    assert.equal(aliceDocAfterUnbind?.bindingVersion, 2);
    assert.equal(aliceDocAfterUnbind?.unbindCount, 1);
    assert.equal(
      aliceDocAfterUnbind?.auditLog?.length,
      (aliceDocBeforeUnbind.auditLog || []).length + 1,
      'Previous audit history must be preserved and exactly one user unlink entry appended'
    );
    assert.ok(
      (aliceDocAfterUnbind?.auditLog || []).some((e: any) => e.action === 'device_unbound'),
      'Audit log must record device_unbound'
    );

    const { unbindLicenseDeviceForUser } = await import('../server/licenses');
    const crossServiceUnbind = await unbindLicenseDeviceForUser(bobLicId, {
      googleSub: userSecond.googleSub,
      email: userSecond.email,
      emailVerified: true,
    });
    assert.equal(crossServiceUnbind.success, false);
    if (!crossServiceUnbind.success) {
      assert.equal(crossServiceUnbind.status, 403);
      assert.equal(crossServiceUnbind.code, 'UNAUTHORIZED');
    }

    // 11f. Previous device CANNOT silently reclaim Alice's unbound license; new Phone 2 CAN activate
    const alicePhone1Reclaim = await invokeApi({
      method: 'POST',
      url: '/api/licenses/validate',
      body: { licenseKey: aliceLicKey, deviceInfo: alicePhone1 },
    });
    assert.equal(alicePhone1Reclaim.statusCode, 403);
    assert.equal(alicePhone1Reclaim.json.code, 'DEVICE_MISMATCH');

    const alicePhone2Activate = await invokeApi({
      method: 'POST',
      url: '/api/licenses/activate',
      body: { licenseKey: aliceLicKey, deviceInfo: alicePhone2 },
    });
    assert.equal(alicePhone2Activate.statusCode, 200);
    assert.equal(alicePhone2Activate.json.license.linkedDevice.deviceId, alicePhone2.deviceId);

    // Also run /api/licenses/validate on Phone 2 to ensure periodic validation never clears or overwrites lastUserUnboundAt
    const alicePhone2Validate = await invokeApi({
      method: 'POST',
      url: '/api/licenses/validate',
      body: { licenseKey: aliceLicKey, deviceInfo: alicePhone2 },
    });
    assert.equal(alicePhone2Validate.statusCode, 200);
    assert.equal(
      collections.get('licenses')?.get(aliceLicId)?.lastUserUnboundAt,
      winningUnbind.json.licenseSummary.license.lastUserUnboundAt,
      'Activating and validating the same license key on a replacement phone must NEVER reset, clear, or overwrite lastUserUnboundAt'
    );

    // 11g. 24-hour cooldown is enforced on HTTP endpoint & service helper after re-activation
    const cooldownHttpUnbind = await invokeApi({
      method: 'POST',
      url: '/api/account/license/unbind',
      headers: {
        cookie: aliceFreshCookie,
        origin: 'https://zoyalive.vercel.app',
      },
      body: {},
    });
    assert.equal(cooldownHttpUnbind.statusCode, 429);
    assert.equal(cooldownHttpUnbind.json.code, 'UNBIND_COOLDOWN_ACTIVE');
    assert.equal(
      cooldownHttpUnbind.json.nextUnbindAvailableAt,
      winningUnbind.json.licenseSummary.license.nextUnbindAvailableAt
    );

    // Confirm dashboard refresh returns authoritative lastUserUnboundAt, nextUnbindAvailableAt & canUnbindDevice: false during cooldown
    const dashDuringCooldown = await invokeApi({
      method: 'GET',
      url: '/api/account/dashboard',
      headers: { cookie: aliceFreshCookie },
    });
    assert.equal(dashDuringCooldown.statusCode, 200);
    assert.equal(dashDuringCooldown.json.licenseSummary.license.canUnbindDevice, false);
    assert.equal(
      dashDuringCooldown.json.licenseSummary.license.lastUserUnboundAt,
      winningUnbind.json.licenseSummary.license.lastUserUnboundAt,
      'Dashboard reload after replacement phone activation must return the exact original lastUserUnboundAt timestamp'
    );
    assert.equal(
      dashDuringCooldown.json.licenseSummary.license.nextUnbindAvailableAt,
      winningUnbind.json.licenseSummary.license.nextUnbindAvailableAt,
      'Dashboard reload after replacement phone activation must return the exact same nextUnbindAvailableAt unlock time'
    );
    assert.equal(
      dashDuringCooldown.json.licenseSummary.license.linkedDevice?.deviceModel,
      alicePhone2.deviceModel,
      'Dashboard must display the newly activated replacement phone model during cooldown'
    );

    // Confirm logout + re-login preserves the exact same lastUserUnboundAt and nextUnbindAvailableAt unlock time
    const logoutDuringCooldown = await invokeApi({
      method: 'POST',
      url: '/api/auth/logout',
      headers: {
        cookie: aliceFreshCookie,
        origin: 'https://zoyalive.vercel.app',
      },
    });
    assert.equal(logoutDuringCooldown.statusCode, 200);

    const { signedCookie: aliceReloginCookieVal } = await createUserSession(
      userSecond,
      fakeReq,
      process.env.SESSION_SECRET!
    );
    aliceFreshCookie = `${USER_SESSION_COOKIE_NAME}=${aliceReloginCookieVal}`;

    const dashAfterRelogin = await invokeApi({
      method: 'GET',
      url: '/api/account/dashboard',
      headers: { cookie: aliceFreshCookie },
    });
    assert.equal(dashAfterRelogin.statusCode, 200);
    assert.equal(
      dashAfterRelogin.json.licenseSummary.license.lastUserUnboundAt,
      winningUnbind.json.licenseSummary.license.lastUserUnboundAt,
      'Logout and re-login must preserve the exact original lastUserUnboundAt timestamp'
    );
    assert.equal(
      dashAfterRelogin.json.licenseSummary.license.nextUnbindAvailableAt,
      winningUnbind.json.licenseSummary.license.nextUnbindAvailableAt,
      'Logout and re-login must preserve the exact same nextUnbindAvailableAt unlock time'
    );
    assert.equal(dashAfterRelogin.json.licenseSummary.license.canUnbindDevice, false);

    // 11h. Exactly 24 hours after lastUserUnboundAt, cooldown expires and replacement phone can be unlinked normally
    const storedAliceDoc = collections.get('licenses')?.get(aliceLicId);
    assert.ok(storedAliceDoc);
    storedAliceDoc.lastUserUnboundAt = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    clearLicenseInMemoryCache();

    const dashAfterCooldownExpired = await invokeApi({
      method: 'GET',
      url: '/api/account/dashboard',
      headers: { cookie: aliceFreshCookie },
    });
    assert.equal(dashAfterCooldownExpired.statusCode, 200);
    assert.equal(
      dashAfterCooldownExpired.json.licenseSummary.license.canUnbindDevice,
      true,
      'Once 24 hours have completed, canUnbindDevice must be true for the bound replacement device'
    );
    assert.equal(
      dashAfterCooldownExpired.json.licenseSummary.license.nextUnbindAvailableAt,
      null,
      'Once 24 hours have completed, nextUnbindAvailableAt must be null'
    );
    assert.equal(
      dashAfterCooldownExpired.json.licenseSummary.license.lastUserUnboundAt,
      storedAliceDoc.lastUserUnboundAt,
      'lastUserUnboundAt remains present so the UI can show "Device unlink available again"'
    );

    const postCooldownHttpUnbind = await invokeApi({
      method: 'POST',
      url: '/api/account/license/unbind',
      headers: {
        cookie: aliceFreshCookie,
        origin: 'https://zoyalive.vercel.app',
      },
      body: {},
    });
    assert.equal(postCooldownHttpUnbind.statusCode, 200);
    assert.equal(postCooldownHttpUnbind.json.success, true);
    assert.equal(postCooldownHttpUnbind.json.licenseSummary.status, 'unactivated');

    // 11i. Verify per-minute HTTP rate limit (429 RATE_LIMITED after 10 requests), then reset and verify revoked license cannot be unlinked (403 LICENSE_REVOKED)
    const rateLimitedHttpUnbind = await invokeApi({
      method: 'POST',
      url: '/api/account/license/unbind',
      headers: {
        cookie: aliceFreshCookie,
        origin: 'https://zoyalive.vercel.app',
      },
      body: {},
    });
    assert.equal(rateLimitedHttpUnbind.statusCode, 429);
    assert.equal(rateLimitedHttpUnbind.json.code, 'RATE_LIMITED');

    resetRateLimits();
    await revokeLicense(aliceLicId, { reason: 'Test revocation before user unbind' }, adminUser);
    const revokedHttpUnbind = await invokeApi({
      method: 'POST',
      url: '/api/account/license/unbind',
      headers: {
        cookie: aliceFreshCookie,
        origin: 'https://zoyalive.vercel.app',
      },
      body: {},
    });
    assert.equal(revokedHttpUnbind.statusCode, 403);
    assert.equal(revokedHttpUnbind.json.code, 'LICENSE_REVOKED');

    console.log('PASS 11: POST /api/account/license/unbind enforces auth, CSRF, email ownership, concurrency lock, rate limiting, 24h cooldown, rejects arbitrary IDs/revoked/unbound licenses & enables replacement phone activation.');

    // 12. FCM Unbind Notifications (Post-commit dispatch via HTTP POST /api/account/license/unbind, non-rollback on FCM failure, zero token leakage)
    resetRateLimits();
    const userFcmPayloads: LicenseFcmTransportPayload[] = [];
    setLicenseFcmSenderForTesting(async (payload) => {
      userFcmPayloads.push(payload);
      return { ok: true, messageId: `projects/zoya-updates/messages/user_unbind_${userFcmPayloads.length}` };
    });

    const userFcmLic = await createLifetimeLicense(
      { customerName: 'Alice Updated', customerEmail: 'alice@example.com', licenseType: 'Lifetime' },
      adminUser
    );
    assert.equal(userFcmLic.success, true);
    const userFcmLicId = userFcmLic.success ? userFcmLic.license.id : '';
    const userFcmLicKey = userFcmLic.success ? userFcmLic.generatedKey : '';

    const aliceFcmPhone1 = {
      deviceId: 'android_alice_fcm_phone_010',
      deviceModel: 'Google Pixel 9',
      androidVersion: 'Android 15',
      appVersion: '2.7.0',
    };
    const aliceFcmPhone2 = {
      deviceId: 'android_alice_fcm_phone_011',
      deviceModel: 'Samsung Galaxy S25',
      androidVersion: 'Android 15',
      appVersion: '2.7.0',
    };
    const aliceFcmToken1 = 'fcm_user_alice_phone1_token_1111222233334444';
    const aliceFcmToken2 = 'fcm_user_alice_phone2_token_5555666677778888';

    // Activate & register FCM token on Alice's Phone 1
    const actUserFcm1 = await invokeApi({
      method: 'POST',
      url: '/api/licenses/activate',
      body: { licenseKey: userFcmLicKey, deviceInfo: aliceFcmPhone1 },
    });
    assert.equal(actUserFcm1.statusCode, 200);

    const regUserFcm1 = await invokeApi({
      method: 'POST',
      url: '/api/licenses/fcm/register',
      body: { licenseKey: userFcmLicKey, deviceId: aliceFcmPhone1.deviceId, fcmToken: aliceFcmToken1 },
    });
    assert.equal(regUserFcm1.statusCode, 200);

    // Confirm dashboard NEVER exposes deviceFcmToken
    const dashWithToken = await invokeApi({
      method: 'GET',
      url: '/api/account/dashboard',
      headers: { cookie: aliceFreshCookie },
    });
    assert.equal(dashWithToken.statusCode, 200);
    assert.equal(JSON.stringify(dashWithToken.json).includes(aliceFcmToken1), false, 'User dashboard must never expose FCM token');

    userFcmPayloads.length = 0;
    const { signedCookie: bobCookieVal } = await createUserSession(
      await upsertGoogleUser({
        sub: 'bob_sub_777888999',
        email: 'bob@example.com',
        emailVerified: true,
        name: 'Bob Other',
        picture: null,
      }),
      fakeReq,
      process.env.SESSION_SECRET!
    );

    // Cross-account HTTP unbind attempt on Alice's license must fail with 403 UNAUTHORIZED and send ZERO FCM notifications
    const crossAccountHttpUnbindFcm = await invokeApi({
      method: 'POST',
      url: '/api/account/license/unbind',
      headers: {
        cookie: `${USER_SESSION_COOKIE_NAME}=${bobCookieVal}`,
        origin: 'https://zoyalive.vercel.app',
      },
      body: { licenseId: userFcmLicId },
    });
    assert.equal(crossAccountHttpUnbindFcm.statusCode, 403);
    assert.equal(crossAccountHttpUnbindFcm.json.code, 'UNAUTHORIZED');
    assert.equal(userFcmPayloads.length, 0, 'Unauthorized cross-account unbind attempt must never send FCM notification');

    // Owner HTTP unbind commits transaction, clears token, sends device-specific license_unbound notification
    const ownerFcmUnbind = await invokeApi({
      method: 'POST',
      url: '/api/account/license/unbind',
      headers: {
        cookie: aliceFreshCookie,
        origin: 'https://zoyalive.vercel.app',
      },
      body: {},
    });
    assert.equal(ownerFcmUnbind.statusCode, 200);
    assert.equal(ownerFcmUnbind.json.success, true);
    assert.equal(JSON.stringify(ownerFcmUnbind.json).includes(aliceFcmToken1), false, 'Unbind response must never expose FCM token');
    assert.equal(userFcmPayloads.length, 1, 'Unbind must dispatch exactly one device-specific FCM message');
    assert.equal(userFcmPayloads[0].token, aliceFcmToken1);
    assert.equal(userFcmPayloads[0].eventType, 'license_unbound');
    assert.equal(userFcmPayloads[0].data.event, 'license_unbound');
    assert.equal(userFcmPayloads[0].data.type, 'license_unbound');
    assert.equal(userFcmPayloads[0].data.action, 'OPEN_LICENSE_ACTIVATION');
    assert.equal(userFcmPayloads[0].data.deviceId, aliceFcmPhone1.deviceId, 'Unbind FCM event must carry exact Phone 1 deviceId');
    assert.equal(userFcmPayloads[0].data.bindingVersion, '1', 'Unbind FCM event must carry terminated bindingVersion (1)');
    assert.ok(typeof userFcmPayloads[0].data.eventId === 'string' && userFcmPayloads[0].data.eventId.startsWith('evt_'));
    const firstUserEventId = userFcmPayloads[0].data.eventId;
    assert.equal(userFcmPayloads[0].data.initiatedBy, 'user');
    assert.equal(JSON.stringify(userFcmPayloads[0].data).includes(userFcmLicKey), false);
    assert.equal(collections.get('licenses')?.get(userFcmLicId)?.deviceFcmToken, null);
    assert.equal(collections.get('licenses')?.get(userFcmLicId)?.bindingVersion, 2);

    // Activate on Phone 2 (bindingVersion 2), register token 2, verify cooldown blocks unbind WITHOUT sending FCM, then expire cooldown & test FCM outage non-rollback
    const actUserFcm2 = await invokeApi({
      method: 'POST',
      url: '/api/licenses/activate',
      body: { licenseKey: userFcmLicKey, deviceInfo: aliceFcmPhone2 },
    });
    assert.equal(actUserFcm2.statusCode, 200);
    assert.equal(actUserFcm2.json?.license?.bindingVersion, 2);

    const regUserFcm2 = await invokeApi({
      method: 'POST',
      url: '/api/licenses/fcm/register',
      body: { licenseKey: userFcmLicKey, deviceId: aliceFcmPhone2.deviceId, fcmToken: aliceFcmToken2 },
    });
    assert.equal(regUserFcm2.statusCode, 200);

    userFcmPayloads.length = 0;
    const cooldownBlocked = await unbindLicenseDeviceForUser(userFcmLicId, {
      googleSub: userSecond.googleSub,
      email: userSecond.email,
      emailVerified: true,
    });
    assert.equal(cooldownBlocked.success, false);
    if (!cooldownBlocked.success) {
      assert.equal(cooldownBlocked.status, 429);
    }
    assert.equal(userFcmPayloads.length, 0, 'Cooldown-blocked unbind must not send FCM notification');

    // Expire cooldown, simulate FCM throw -> unbind MUST still commit
    const userFcmDoc = collections.get('licenses')?.get(userFcmLicId);
    assert.ok(userFcmDoc);
    userFcmDoc.lastUserUnboundAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    clearLicenseInMemoryCache();

    setLicenseFcmSenderForTesting(async (payload) => {
      userFcmPayloads.push(payload);
      throw new Error('Simulated FCM outage during user unbind');
    });

    const userUnbindFcmOutage = await unbindLicenseDeviceForUser(userFcmLicId, {
      googleSub: userSecond.googleSub,
      email: userSecond.email,
      emailVerified: true,
    });
    assert.equal(userUnbindFcmOutage.success, true, 'Unbind must not roll back when FCM fails');
    assert.equal(userFcmPayloads.length, 1);
    assert.equal(userFcmPayloads[0].token, aliceFcmToken2);
    assert.equal(userFcmPayloads[0].data.deviceId, aliceFcmPhone2.deviceId, 'Second unbind FCM event must carry Phone 2 deviceId');
    assert.equal(userFcmPayloads[0].data.bindingVersion, '2', 'Second unbind FCM event must carry terminated bindingVersion (2)');
    assert.ok(typeof userFcmPayloads[0].data.eventId === 'string' && userFcmPayloads[0].data.eventId !== firstUserEventId, 'Each unbind event must have a unique eventId');
    assert.equal(collections.get('licenses')?.get(userFcmLicId)?.status, 'unactivated');
    assert.equal(collections.get('licenses')?.get(userFcmLicId)?.bindingVersion, 3);
    assert.equal(collections.get('licenses')?.get(userFcmLicId)?.deviceFcmToken, null);

    setLicenseFcmSenderForTesting(null);
    console.log('PASS 12: Owner HTTP unbind dispatches post-commit FCM notification with deviceId, unique eventId & bindingVersion while blocking unauthorized cross-account requests.');

    // 13. User Dashboard "Unlink This Device" + "Unlink Android Device?" Modal, 24-Hour Cooldown Countdown, Single Sign Out Control & Verified Owner Device Restoration
    resetRateLimits();
    const dashboardSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/AccountDashboard.tsx'),
      'utf-8'
    );
    assert.equal(
      dashboardSource.includes('<span>Unlink This Device</span>') &&
        dashboardSource.includes('data-testid="unlink-device-button"'),
      true,
      'User AccountDashboard.tsx must expose the "Unlink This Device" action button in Device Activation'
    );
    assert.equal(
      dashboardSource.includes('Unlink Android Device?') &&
        dashboardSource.includes('This will release the currently bound Android device.') &&
        dashboardSource.includes('The Lifetime license entitlement will remain intact.') &&
        dashboardSource.includes('The same license key can be activated on a replacement Android device.') &&
        dashboardSource.includes('The previous device will no longer be authorized.') &&
        dashboardSource.includes('Cancel') &&
        dashboardSource.includes('Confirm Unlink'),
      true,
      'User AccountDashboard.tsx must render the "Unlink Android Device?" confirmation modal with all required explanations and Cancel / Confirm Unlink buttons'
    );
    assert.equal(
      dashboardSource.includes('data-testid="unlink-cooldown-warning-section"') &&
        dashboardSource.includes('24-Hour Unlink Cooldown Policy') &&
        dashboardSource.includes('replacement Android phone') &&
        dashboardSource.includes('24 hours') &&
        dashboardSource.includes('exact moment the unlink is') &&
        dashboardSource.includes('cannot unlink a device again while the 24-hour cooldown is active'),
      true,
      'Confirmation modal must display the 24-hour cooldown warning section explaining replacement activation, 24h wait after successful unlink, immediate start at unlink completion, and block during cooldown'
    );
    assert.equal(
      dashboardSource.includes('data-testid="unlink-cooldown-countdown"') &&
        dashboardSource.includes('data-testid="unlink-cooldown-unlock-time"') &&
        dashboardSource.includes('Next unlink available:') &&
        dashboardSource.includes('Next device unlink available in:') &&
        dashboardSource.includes('data-testid="unlink-device-cooldown-explanation"') &&
        dashboardSource.includes('is temporarily unavailable during the 24-hour cooldown') &&
        dashboardSource.includes('disabled={unlinkingDevice || cooldownUiState.active}') &&
        dashboardSource.includes('data-testid="unlink-cooldown-expired"') &&
        dashboardSource.includes('Device unlink available again'),
      true,
      'User AccountDashboard.tsx must prominently display local unlock time ("Next unlink available: ..."), live HH:MM:SS countdown, keep "Unlink This Device" visible but disabled with explanation during cooldown, and display "Device unlink available again" on expiry'
    );
    assert.equal(
      dashboardSource.includes('localStorage') || dashboardSource.includes('sessionStorage'),
      false,
      'Cooldown countdown must derive strictly from server authoritative lastUserUnboundAt and never depend on localStorage or sessionStorage'
    );
    assert.equal(
      dashboardSource.includes('Asia/Kolkata') || dashboardSource.includes('IST'),
      false,
      'AccountDashboard.tsx must use the browser/device local timezone and never hardcode India timezone'
    );
    assert.equal(
      dashboardSource.includes('/api/account/license/unbind') &&
        dashboardSource.includes('body: JSON.stringify({})'),
      true,
      'User AccountDashboard.tsx must call POST /api/account/license/unbind with an empty JSON body so device identity is derived strictly server-side'
    );

    // Verify computeUnlinkCooldownUiState, formatLocalUnlockTime12Hour, resolveAuthoritativeUserUnboundAt & formatCooldownDurationHhMmSs
    const {
      computeUnlinkCooldownUiState,
      formatCooldownDurationHhMmSs,
      formatLocalUnlockTime12Hour,
      resolveAuthoritativeUserUnboundAt,
      USER_UNLINK_COOLDOWN_MS,
    } = await import('../src/components/AccountDashboard');
    assert.equal(USER_UNLINK_COOLDOWN_MS, 24 * 60 * 60 * 1000, 'Cooldown duration must remain exactly 24 hours');
    assert.equal(formatCooldownDurationHhMmSs(86399), '23:59:59');
    assert.equal(formatCooldownDurationHhMmSs(3661), '01:01:01');
    assert.equal(formatCooldownDurationHhMmSs(1), '00:00:01');
    assert.equal(formatCooldownDurationHhMmSs(0), '00:00:00');
    assert.equal(formatCooldownDurationHhMmSs(-100), '00:00:00', 'Negative seconds must clamp to 00:00:00');

    // Verify resolveAuthoritativeUserUnboundAt prioritizes lastUserUnboundAt and falls back to nextUnbindAvailableAt - 24h
    const sampleUnbindIso = '2026-11-29T10:00:00.000Z';
    const sampleNextIso = new Date(Date.parse(sampleUnbindIso) + USER_UNLINK_COOLDOWN_MS).toISOString();
    assert.equal(
      resolveAuthoritativeUserUnboundAt({
        lastUserUnboundAt: sampleUnbindIso,
        nextUnbindAvailableAt: sampleNextIso,
      }),
      sampleUnbindIso
    );
    assert.equal(
      resolveAuthoritativeUserUnboundAt({
        lastUserUnboundAt: null,
        nextUnbindAvailableAt: sampleNextIso,
      }),
      sampleUnbindIso
    );

    // (a) No prior user unbind
    const noUnbindState = computeUnlinkCooldownUiState(null);
    assert.equal(noUnbindState.hasUserUnbindHistory, false);
    assert.equal(noUnbindState.active, false);
    assert.equal(noUnbindState.expired, false);
    assert.equal(noUnbindState.formattedUnlockTime, null);
    assert.equal(noUnbindState.unlockTimeLabel, null);
    assert.equal(noUnbindState.statusText, null);

    // (b) Test 1: Unlink at 10:00 AM local time -> next eligible unlink is tomorrow at 10:00 AM ("Next unlink available: Tomorrow, 10:00 AM")
    const localTenAmDate = new Date(2026, 10, 29, 10, 0, 0, 0); // 10:00:00.000 AM in device/browser local timezone
    const baseUnbindIso = localTenAmDate.toISOString();
    const baseUnbindMs = localTenAmDate.getTime();
    const immediateState = computeUnlinkCooldownUiState(baseUnbindIso, baseUnbindMs);
    assert.equal(immediateState.active, true);
    assert.equal(immediateState.expired, false);
    assert.equal(immediateState.formattedCountdown, '23:59:59');
    assert.equal(immediateState.formattedUnlockTime, 'Tomorrow, 10:00 AM');
    assert.equal(immediateState.unlockTimeLabel, 'Next unlink available: Tomorrow, 10:00 AM');
    assert.equal(immediateState.statusText, 'Next unlink available: Tomorrow, 10:00 AM');
    assert.equal(
      formatLocalUnlockTime12Hour(baseUnbindMs + USER_UNLINK_COOLDOWN_MS, baseUnbindMs),
      'Tomorrow, 10:00 AM'
    );

    const oneSecondLaterState = computeUnlinkCooldownUiState(baseUnbindIso, baseUnbindMs + 1000);
    assert.equal(oneSecondLaterState.active, true);
    assert.equal(oneSecondLaterState.formattedCountdown, '23:59:59');
    assert.equal(oneSecondLaterState.unlockTimeLabel, 'Next unlink available: Tomorrow, 10:00 AM');

    const twoSecondsLaterState = computeUnlinkCooldownUiState(baseUnbindIso, baseUnbindMs + 2000);
    assert.equal(twoSecondsLaterState.active, true);
    assert.equal(twoSecondsLaterState.formattedCountdown, '23:59:58');
    assert.equal(twoSecondsLaterState.unlockTimeLabel, 'Next unlink available: Tomorrow, 10:00 AM');

    // (c) Simulated page refresh / re-login 6 hours 30 minutes 15 seconds after 10:00 AM unlink (4:30:15 PM same day) -> unlock time remains "Tomorrow, 10:00 AM"
    const refreshElapsedMs = (6 * 3600 + 30 * 60 + 15) * 1000;
    const afterRefreshState = computeUnlinkCooldownUiState(
      baseUnbindIso,
      baseUnbindMs + refreshElapsedMs
    );
    assert.equal(afterRefreshState.active, true);
    assert.equal(afterRefreshState.expired, false);
    assert.equal(afterRefreshState.formattedCountdown, '17:29:45');
    assert.equal(afterRefreshState.formattedUnlockTime, 'Tomorrow, 10:00 AM');
    assert.equal(afterRefreshState.unlockTimeLabel, 'Next unlink available: Tomorrow, 10:00 AM');

    // (c-bis) Checking the next morning at 8:00 AM local time (22 hours after unlink, same calendar day as 10:00 AM expiry) -> "Today, 10:00 AM"
    const nextMorningState = computeUnlinkCooldownUiState(
      baseUnbindIso,
      baseUnbindMs + 22 * 3600 * 1000
    );
    assert.equal(nextMorningState.active, true);
    assert.equal(nextMorningState.formattedCountdown, '02:00:00');
    assert.equal(nextMorningState.formattedUnlockTime, 'Today, 10:00 AM');
    assert.equal(nextMorningState.unlockTimeLabel, 'Next unlink available: Today, 10:00 AM');

    // (d) Client clock slightly behind server timestamp (never exceeds 24 hours)
    const clockBehindState = computeUnlinkCooldownUiState(baseUnbindIso, baseUnbindMs - 5000);
    assert.equal(clockBehindState.active, true);
    assert.equal(clockBehindState.remainingMs <= USER_UNLINK_COOLDOWN_MS, true);
    assert.equal(clockBehindState.formattedCountdown, '23:59:59');
    assert.equal(clockBehindState.unlockTimeLabel, 'Next unlink available: Tomorrow, 10:00 AM');

    // (e) 1 second before 24 hours complete -> still active (00:00:01, "Today, 10:00 AM")
    const oneSecBeforeExpiry = computeUnlinkCooldownUiState(
      baseUnbindIso,
      baseUnbindMs + USER_UNLINK_COOLDOWN_MS - 1000
    );
    assert.equal(oneSecBeforeExpiry.active, true);
    assert.equal(oneSecBeforeExpiry.expired, false);
    assert.equal(oneSecBeforeExpiry.formattedCountdown, '00:00:01');
    assert.equal(oneSecBeforeExpiry.unlockTimeLabel, 'Next unlink available: Today, 10:00 AM');

    // (f) Exactly 24 hours complete -> automatically expires and displays "Device unlink available again"
    const exactExpiryState = computeUnlinkCooldownUiState(
      baseUnbindIso,
      baseUnbindMs + USER_UNLINK_COOLDOWN_MS
    );
    assert.equal(exactExpiryState.active, false);
    assert.equal(exactExpiryState.expired, true);
    assert.equal(exactExpiryState.remainingMs, 0);
    assert.equal(exactExpiryState.remainingSeconds, 0);
    assert.equal(exactExpiryState.formattedCountdown, '00:00:00');
    assert.equal(exactExpiryState.formattedUnlockTime, null);
    assert.equal(exactExpiryState.unlockTimeLabel, null);
    assert.equal(exactExpiryState.statusText, 'Device unlink available again');

    // (g) Well past 24 hours -> never negative
    const pastExpiryState = computeUnlinkCooldownUiState(
      baseUnbindIso,
      baseUnbindMs + USER_UNLINK_COOLDOWN_MS + 3600_000
    );
    assert.equal(pastExpiryState.active, false);
    assert.equal(pastExpiryState.expired, true);
    assert.equal(pastExpiryState.remainingMs, 0);
    assert.equal(pastExpiryState.statusText, 'Device unlink available again');
    assert.equal(
      dashboardSource.includes('Logout License'),
      false,
      'User AccountDashboard.tsx must NOT display any Logout License button in Device Activation'
    );
    assert.equal(
      dashboardSource.includes('handleLogoutLicense'),
      false,
      'User AccountDashboard.tsx must NOT retain the handleLogoutLicense frontend handler'
    );
    assert.equal(
      dashboardSource.includes('/api/account/license/logout'),
      false,
      'User AccountDashboard.tsx must NOT invoke /api/account/license/logout'
    );
    assert.equal(
      dashboardSource.includes('Sign Out of Zoyalive'),
      false,
      'User AccountDashboard.tsx must NOT display the duplicate Sign Out of Zoyalive button'
    );
    const signOutButtonMatches = dashboardSource.match(/<span>Sign Out<\/span>/g) || [];
    assert.equal(
      signOutButtonMatches.length,
      1,
      'User AccountDashboard.tsx must expose exactly ONE Sign Out control (the top-right header Sign Out button)'
    );

    const adminManagerSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/admin/LicenseManager.tsx'),
      'utf-8'
    );
    assert.equal(
      /<h3[^>]*>\s*License Management\s*<\/h3>/.test(adminManagerSource),
      true,
      'Admin LicenseManager.tsx must display exact section heading "License Management"'
    );
    assert.equal(
      adminManagerSource.includes('<span>Unbind / Rebind</span>'),
      true,
      'Admin LicenseManager.tsx must display exact action label "Unbind / Rebind"'
    );
    assert.equal(
      adminManagerSource.includes('<span>Revoke License</span>'),
      true,
      'Admin LicenseManager.tsx must display exact action label "Revoke License"'
    );
    assert.equal(
      adminManagerSource.includes('<span>Restore Owner Device (Realme P1 5G)</span>'),
      true,
      'Admin LicenseManager.tsx must display exact action label "Restore Owner Device (Realme P1 5G)"'
    );
    assert.equal(
      adminManagerSource.includes("openActionConfirmDialog('rebind', selectedLicense)") &&
        adminManagerSource.includes("openActionConfirmDialog('restore_device', selectedLicense)") &&
        adminManagerSource.includes("openActionConfirmDialog('revoke', selectedLicense)"),
      true,
      'All three Admin License Management actions must open the confirmation dialog before executing'
    );
    assert.equal(
      adminManagerSource.includes('setSelectedLicenseId(loadedLicenses[0].id)'),
      false,
      'Admin LicenseManager.tsx must NOT auto-select the first license on page load'
    );
    assert.equal(
      adminManagerSource.includes('{selectedLicense && (') &&
        adminManagerSource.includes('data-testid="license-record-details-card"') &&
        adminManagerSource.includes('data-testid="close-license-details-button"') &&
        adminManagerSource.includes('<span>Close Details</span>'),
      true,
      'Admin LicenseManager.tsx must keep LICENSE RECORD DETAILS card hidden until a license is selected and provide a Close Details control'
    );
    const unbindIdx = adminManagerSource.indexOf('<span>Unbind / Rebind</span>');
    const restoreIdx = adminManagerSource.indexOf('<span>Restore Owner Device (Realme P1 5G)</span>');
    const revokeIdx = adminManagerSource.indexOf('<span>Revoke License</span>');
    assert.equal(
      unbindIdx > 0 && restoreIdx > unbindIdx && revokeIdx > restoreIdx,
      true,
      'Admin LicenseManager.tsx must render Unbind / Rebind and Restore Owner Device (Realme P1 5G) above Revoke License'
    );

    // Create owner account & active Realme P1 5G license
    const ownerUser = await upsertGoogleUser({
      sub: 'owner_riyajul_sub_001',
      email: 'riyajulansari113b@gmail.com',
      emailVerified: true,
      name: 'Riyajul Ansari',
      picture: null,
    });
    const { signedCookie: ownerCookieVal } = await createUserSession(
      ownerUser,
      fakeReq,
      process.env.SESSION_SECRET!
    );
    const ownerCookie = `${USER_SESSION_COOKIE_NAME}=${ownerCookieVal}`;

    const ownerLicCreate = await createLifetimeLicense(
      {
        customerName: 'Riyajul Ansari',
        customerEmail: 'riyajulansari113b@gmail.com',
        licenseType: 'Lifetime',
      },
      adminUser
    );
    assert.equal(ownerLicCreate.success, true);
    const ownerLicId = ownerLicCreate.success ? ownerLicCreate.license.id : '';
    const ownerLicKey = ownerLicCreate.success ? ownerLicCreate.generatedKey : '';

    const realmeP1Device = {
      deviceId: 'android_realme_p1_5g_rmx3870_verified_01',
      deviceModel: 'Realme P1 5G',
      androidVersion: 'Android 14',
      appVersion: '2.7.0',
    };
    const otherAndroidDevice = {
      deviceId: 'android_intruder_phone_999',
      deviceModel: 'Nothing Phone (2)',
      androidVersion: 'Android 14',
      appVersion: '2.7.0',
    };

    const actOwnerRealme = await invokeApi({
      method: 'POST',
      url: '/api/licenses/activate',
      body: { licenseKey: ownerLicKey, deviceInfo: realmeP1Device },
    });
    assert.equal(actOwnerRealme.statusCode, 200);
    assert.equal(actOwnerRealme.json?.license?.status, 'active');
    assert.equal(actOwnerRealme.json?.license?.bindingVersion, 1);

    // Dashboard summary for active bound Lifetime license must report canUnbindDevice: true
    const ownerDashBeforeLogout = await invokeApi({
      method: 'GET',
      url: '/api/account/dashboard',
      headers: { cookie: ownerCookie },
    });
    assert.equal(ownerDashBeforeLogout.statusCode, 200);
    assert.equal(ownerDashBeforeLogout.json?.licenseSummary?.status, 'active');
    assert.equal(
      ownerDashBeforeLogout.json?.licenseSummary?.license?.canUnbindDevice,
      true,
      'User dashboard summary must report canUnbindDevice: true for active bound Lifetime license'
    );

    // Cross-user Logout License attempt must be rejected (403 UNAUTHORIZED)
    const crossUserLogout = await invokeApi({
      method: 'POST',
      url: '/api/account/license/logout',
      headers: {
        cookie: `${USER_SESSION_COOKIE_NAME}=${bobCookieVal}`,
        origin: 'https://zoyalive.vercel.app',
      },
      body: { licenseId: ownerLicId },
    });
    assert.equal(crossUserLogout.statusCode, 403);
    assert.equal(crossUserLogout.json?.code, 'UNAUTHORIZED');

    // Snapshot Firestore record before Logout License
    const beforeLogoutDoc = JSON.parse(
      JSON.stringify(collections.get('licenses')?.get(ownerLicId))
    );
    assert.equal(beforeLogoutDoc.status, 'active');
    assert.equal(beforeLogoutDoc.linkedDevice.deviceId, realmeP1Device.deviceId);
    assert.equal(beforeLogoutDoc.bindingVersion, 1);
    assert.equal(beforeLogoutDoc.unbindCount, 0);
    assert.equal(beforeLogoutDoc.lastUnboundAt, null);
    assert.equal(beforeLogoutDoc.lastUserUnboundAt, null);
    assert.equal(beforeLogoutDoc.lastUnboundDeviceId, null);

    // Track FCM to confirm Logout License sends ZERO unbind notifications
    userFcmPayloads.length = 0;
    setLicenseFcmSenderForTesting(async (payload) => {
      userFcmPayloads.push(payload);
      return { ok: true, messageId: 'should_not_send' };
    });

    // Owner executes Logout License via Vercel rewrite route
    const ownerLogoutRes = await invokeApi({
      method: 'POST',
      url: '/api/auth?__route=/api/account/license/logout',
      headers: {
        cookie: ownerCookie,
        origin: 'https://zoyalive.vercel.app',
      },
      body: { licenseId: ownerLicId },
    });
    setLicenseFcmSenderForTesting(null);
    assert.equal(ownerLogoutRes.statusCode, 200);
    assert.equal(ownerLogoutRes.json?.success, true);
    assert.equal(ownerLogoutRes.json?.loggedOut, true);
    assert.equal(ownerLogoutRes.json?.deviceBindingPreserved, true);
    assert.equal(userFcmPayloads.length, 0, 'Logout License must never send a license_unbound FCM event');

    // Website session must now be logged out (cookie cleared & session invalidated)
    const dashAfterLogout = await invokeApi({
      method: 'GET',
      url: '/api/account/dashboard',
      headers: { cookie: ownerCookie },
    });
    assert.equal(dashAfterLogout.statusCode, 401, 'Website dashboard session must be invalidated after Logout License');

    // Server-side license binding, bindingVersion, timestamps, unbindCount & auditLog must remain 100% unchanged!
    const afterLogoutDoc = collections.get('licenses')?.get(ownerLicId);
    assert.ok(afterLogoutDoc);
    assert.equal(afterLogoutDoc.status, 'active', 'Logout License must NOT reset active license to unactivated');
    assert.deepEqual(
      afterLogoutDoc.linkedDevice,
      beforeLogoutDoc.linkedDevice,
      'Logout License must NOT clear server-side linkedDevice binding'
    );
    assert.equal(afterLogoutDoc.bindingVersion, beforeLogoutDoc.bindingVersion, 'Logout License must NOT change bindingVersion');
    assert.equal(afterLogoutDoc.lastUnboundAt, null, 'Logout License must NOT update lastUnboundAt');
    assert.equal(afterLogoutDoc.lastUserUnboundAt, null, 'Logout License must NOT update lastUserUnboundAt');
    assert.equal(afterLogoutDoc.lastUnboundDeviceId, null, 'Logout License must NOT update lastUnboundDeviceId');
    assert.equal(afterLogoutDoc.unbindCount, 0, 'Logout License must NOT increment unbindCount');
    assert.equal(afterLogoutDoc.licenseType, 'Lifetime', 'Lifetime entitlement must remain intact');
    assert.deepEqual(afterLogoutDoc.auditLog, beforeLogoutDoc.auditLog, 'Audit history must remain intact');

    // Same bound Android device (Realme P1 5G) can enter the same valid license key and authenticate again after logout
    const sameDeviceReauthActivate = await invokeApi({
      method: 'POST',
      url: '/api/licenses/activate',
      body: { licenseKey: ownerLicKey, deviceInfo: realmeP1Device },
    });
    assert.equal(sameDeviceReauthActivate.statusCode, 200, 'Same bound device must authenticate via /activate after logout');
    assert.equal(sameDeviceReauthActivate.json?.valid, true);
    assert.equal(sameDeviceReauthActivate.json?.status, 'active');

    const sameDeviceReauthVerify = await invokeApi({
      method: 'POST',
      url: '/api/licenses/verify',
      body: { licenseKey: ownerLicKey, deviceInfo: realmeP1Device },
    });
    assert.equal(sameDeviceReauthVerify.statusCode, 200, 'Same bound device must verify via /verify after logout');
    assert.equal(sameDeviceReauthVerify.json?.valid, true);

    // Different Android device must NOT gain access after user logged out
    const differentDeviceAfterLogout = await invokeApi({
      method: 'POST',
      url: '/api/licenses/activate',
      body: { licenseKey: ownerLicKey, deviceInfo: otherAndroidDevice },
    });
    assert.equal(differentDeviceAfterLogout.statusCode, 403, 'Different device must still be blocked after Logout License');
    assert.equal(differentDeviceAfterLogout.json?.code, 'DEVICE_MISMATCH');

    // Verify top-right "Sign Out" control (POST /api/auth/logout) logs out ONLY the website session and leaves license binding untouched
    const { signedCookie: ownerCookieVal2 } = await createUserSession(
      ownerUser,
      fakeReq,
      process.env.SESSION_SECRET!
    );
    const ownerCookie2 = `${USER_SESSION_COOKIE_NAME}=${ownerCookieVal2}`;
    const beforeWebsiteSignOutDoc = JSON.parse(
      JSON.stringify(collections.get('licenses')?.get(ownerLicId))
    );
    const topRightSignOutRes = await invokeApi({
      method: 'POST',
      url: '/api/auth/logout',
      headers: {
        cookie: ownerCookie2,
        origin: 'https://zoyalive.vercel.app',
      },
    });
    assert.equal(topRightSignOutRes.statusCode, 200);
    assert.equal(topRightSignOutRes.json?.success, true);

    const dashAfterTopRightSignOut = await invokeApi({
      method: 'GET',
      url: '/api/account/dashboard',
      headers: { cookie: ownerCookie2 },
    });
    assert.equal(
      dashAfterTopRightSignOut.statusCode,
      401,
      'Top-right Sign Out must invalidate the website dashboard session'
    );
    const afterWebsiteSignOutDoc = collections.get('licenses')?.get(ownerLicId);
    assert.deepEqual(
      afterWebsiteSignOutDoc,
      beforeWebsiteSignOutDoc,
      'Top-right Sign Out must NOT modify linkedDevice, bindingVersion, status, activation history, or auditLog'
    );

    // Admin Unbind / Rebind still works, and verified Owner-Device Restoration is strictly restricted to verified identity
    const { rebindLicenseDeviceByAdmin, restoreOwnerDeviceBindingByAdmin } = await import(
      '../server/licenses'
    );
    const {
      isEligibleForOwnerDeviceRestoration,
      diagnoseOwnerDeviceRestorationEligibility,
    } = await import('../src/components/admin/LicenseManager');

    // Newly issued unactivated owner license without lastUnboundDeviceId must be diagnosed as ineligible without guessing
    const neverActivatedOwnerDiagnosis = diagnoseOwnerDeviceRestorationEligibility({
      ...(collections.get('licenses')?.get(ownerLicId) as any),
      status: 'unactivated',
      linkedDevice: null,
      lastUnboundDeviceId: null,
    });
    assert.equal(neverActivatedOwnerDiagnosis.isCanonicalOwner, true);
    assert.equal(neverActivatedOwnerDiagnosis.eligible, false);
    assert.equal(
      neverActivatedOwnerDiagnosis.reason.includes('lastUnboundDeviceId is not recorded'),
      true
    );

    // While active and bound, owner license is NOT eligible for restoration button
    assert.equal(
      isEligibleForOwnerDeviceRestoration(collections.get('licenses')?.get(ownerLicId) as any),
      false,
      'Active bound owner license must not show Restore Owner Device action'
    );

    const adminUnbindOwner = await rebindLicenseDeviceByAdmin(
      ownerLicId,
      { reason: 'Accidental unbind during testing' },
      adminUser
    );
    assert.equal(adminUnbindOwner.success, true, 'Admin Unbind/Rebind must continue to work');
    if (adminUnbindOwner.success) {
      assert.equal(adminUnbindOwner.license.status, 'unactivated');
      assert.equal(adminUnbindOwner.license.linkedDevice, null);
      assert.equal(adminUnbindOwner.license.lastUnboundDeviceId, realmeP1Device.deviceId);
      assert.equal(adminUnbindOwner.license.bindingVersion, 2);
      assert.equal(
        isEligibleForOwnerDeviceRestoration(adminUnbindOwner.license as any),
        true,
        'Unbound canonical owner license with Realme P1 5G audit corroboration must be eligible for Restore Owner Device action'
      );
      const eligibleDiagnosis = diagnoseOwnerDeviceRestorationEligibility(
        adminUnbindOwner.license as any
      );
      assert.equal(eligibleDiagnosis.eligible, true);
      assert.equal(eligibleDiagnosis.recordedLastUnboundDeviceId, realmeP1Device.deviceId);
      assert.equal(eligibleDiagnosis.auditCorroboratedModel, 'Realme P1 5G');
    }

    // 7a. Arbitrary non-owner user license CANNOT use restoreOwnerDeviceBindingByAdmin or show the restoration UI button
    const nonOwnerUnbind = await rebindLicenseDeviceByAdmin(
      bobLicId,
      { reason: 'Admin unbind Bob phone' },
      adminUser
    );
    assert.equal(nonOwnerUnbind.success, true);
    if (nonOwnerUnbind.success) {
      assert.equal(
        isEligibleForOwnerDeviceRestoration(nonOwnerUnbind.license as any),
        false,
        'Non-owner unbound license must NEVER show Restore Owner Device action in UI'
      );
    }
    const nonOwnerRestoreAttempt = await restoreOwnerDeviceBindingByAdmin(
      bobLicId,
      { deviceId: bobPhone.deviceId, expectedDeviceModel: 'Realme P1 5G' },
      adminUser
    );
    assert.equal(nonOwnerRestoreAttempt.success, false, 'Non-owner license must NEVER be eligible for owner device restoration');
    if (!nonOwnerRestoreAttempt.success) {
      assert.equal(nonOwnerRestoreAttempt.status, 403);
      assert.equal(nonOwnerRestoreAttempt.code, 'FORBIDDEN_NON_OWNER');
    }

    // 7b. Missing / guessed / mismatched deviceId or missing / empty / wrong-case / different expectedDeviceModel on owner license is rejected without modifying record
    const missingIdRestore = await restoreOwnerDeviceBindingByAdmin(
      ownerLicId,
      { deviceId: '', expectedDeviceModel: 'Realme P1 5G' },
      adminUser
    );
    assert.equal(missingIdRestore.success, false);
    if (!missingIdRestore.success) {
      assert.equal(missingIdRestore.code, 'UNVERIFIABLE_DEVICE_IDENTITY');
    }

    const missingModelRestore = await restoreOwnerDeviceBindingByAdmin(
      ownerLicId,
      { deviceId: realmeP1Device.deviceId },
      adminUser
    );
    assert.equal(missingModelRestore.success, false, 'Missing expectedDeviceModel must be rejected');
    if (!missingModelRestore.success) {
      assert.equal(missingModelRestore.status, 403);
      assert.equal(missingModelRestore.code, 'DEVICE_IDENTITY_MISMATCH');
    }

    const emptyModelRestore = await restoreOwnerDeviceBindingByAdmin(
      ownerLicId,
      { deviceId: realmeP1Device.deviceId, expectedDeviceModel: '   ' },
      adminUser
    );
    assert.equal(emptyModelRestore.success, false, 'Empty expectedDeviceModel must be rejected');
    if (!emptyModelRestore.success) {
      assert.equal(emptyModelRestore.status, 403);
      assert.equal(emptyModelRestore.code, 'DEVICE_IDENTITY_MISMATCH');
    }

    const wrongCaseModelRestore = await restoreOwnerDeviceBindingByAdmin(
      ownerLicId,
      { deviceId: realmeP1Device.deviceId, expectedDeviceModel: 'realme p1 5g' },
      adminUser
    );
    assert.equal(wrongCaseModelRestore.success, false, 'Non-exact case expectedDeviceModel must be rejected');
    if (!wrongCaseModelRestore.success) {
      assert.equal(wrongCaseModelRestore.status, 403);
      assert.equal(wrongCaseModelRestore.code, 'DEVICE_IDENTITY_MISMATCH');
    }

    const wrongIdRestore = await restoreOwnerDeviceBindingByAdmin(
      ownerLicId,
      { deviceId: 'android_guessed_wrong_device_id_999', expectedDeviceModel: 'Realme P1 5G' },
      adminUser
    );
    assert.equal(wrongIdRestore.success, false);
    if (!wrongIdRestore.success) {
      assert.equal(wrongIdRestore.status, 403);
      assert.equal(wrongIdRestore.code, 'DEVICE_IDENTITY_MISMATCH');
    }

    const wrongModelRestore = await restoreOwnerDeviceBindingByAdmin(
      ownerLicId,
      { deviceId: realmeP1Device.deviceId, expectedDeviceModel: 'Fake Model X' },
      adminUser
    );
    assert.equal(wrongModelRestore.success, false);
    if (!wrongModelRestore.success) {
      assert.equal(wrongModelRestore.status, 403);
      assert.equal(wrongModelRestore.code, 'DEVICE_IDENTITY_MISMATCH');
    }

    // Confirm owner record was NOT modified by any failed restoration attempt
    const ownerDocAfterFailedRestores = collections.get('licenses')?.get(ownerLicId);
    assert.equal(ownerDocAfterFailedRestores?.status, 'unactivated');
    assert.equal(ownerDocAfterFailedRestores?.linkedDevice, null);
    assert.equal(ownerDocAfterFailedRestores?.lastUnboundDeviceId, realmeP1Device.deviceId);

    // 7c. Verified owner Realme P1 5G device identity succeeds, preserves lifetime entitlement & audit history, and allows phone to authenticate
    const auditLenBeforeRestore = (ownerDocAfterFailedRestores?.auditLog || []).length;
    const originalActivatedAt = ownerDocAfterFailedRestores?.activatedAt;
    const verifiedRestore = await restoreOwnerDeviceBindingByAdmin(
      ownerLicId,
      {
        deviceId: realmeP1Device.deviceId,
        expectedDeviceModel: 'Realme P1 5G',
        androidVersion: realmeP1Device.androidVersion,
        appVersion: realmeP1Device.appVersion,
        reason: 'Restoring verified owner Realme P1 5G binding after test unbind',
      },
      adminUser
    );
    assert.equal(verifiedRestore.success, true, 'Verified owner Realme P1 5G restoration must succeed');
    if (verifiedRestore.success) {
      assert.equal(verifiedRestore.license.status, 'active');
      assert.equal(verifiedRestore.license.licenseType, 'Lifetime');
      assert.equal(verifiedRestore.license.activatedAt, originalActivatedAt, 'Original activatedAt must be preserved');
      assert.equal(verifiedRestore.license.linkedDevice?.deviceId, realmeP1Device.deviceId);
      assert.equal(verifiedRestore.license.linkedDevice?.deviceModel, 'Realme P1 5G');
      assert.equal(verifiedRestore.license.lastUnboundDeviceId, null);
      assert.equal(verifiedRestore.license.bindingVersion, 2);
      assert.equal(verifiedRestore.license.auditLog.length, auditLenBeforeRestore + 1, 'Full audit history must be preserved and appended');
    }

    const realmeVerifyAfterRestore = await invokeApi({
      method: 'POST',
      url: '/api/licenses/verify',
      body: { licenseKey: ownerLicKey, deviceInfo: realmeP1Device },
    });
    assert.equal(realmeVerifyAfterRestore.statusCode, 200);
    assert.equal(realmeVerifyAfterRestore.json?.valid, true);

    // 7d. Verify Admin HTTP API payloads matching LicenseManager confirmation dialog actions (rebind, restore_device, revoke)
    process.env.ADMIN_JWT_SECRET =
      process.env.ADMIN_JWT_SECRET || 'test_admin_jwt_secret_minimum_32_bytes_secure_01';
    const { createToken: createAdminToken } = await import('../server/auth');
    const adminSessionToken = createAdminToken(adminUser);

    // Action A: Confirm Unbind / Rebind via POST /api/admin/licenses/:id
    const httpAdminRebind = await invokeApi({
      method: 'POST',
      url: `/api/admin/licenses/${ownerLicId}`,
      headers: {
        authorization: `Bearer ${adminSessionToken}`,
        origin: 'https://zoyalive.vercel.app',
      },
      body: {
        action: 'rebind',
        reason: 'Administrative device unbind / rebind',
      },
    });
    assert.equal(httpAdminRebind.statusCode, 200, 'HTTP Admin Unbind / Rebind action must succeed on Confirm');
    assert.equal(httpAdminRebind.json?.license?.status, 'unactivated');
    assert.equal(httpAdminRebind.json?.license?.linkedDevice, null);
    assert.equal(httpAdminRebind.json?.license?.lastUnboundDeviceId, realmeP1Device.deviceId);

    // Action C: Confirm Restore Owner Device (Realme P1 5G) via POST /api/admin/licenses/:id
    const httpAdminRestore = await invokeApi({
      method: 'POST',
      url: `/api/admin/licenses/${ownerLicId}`,
      headers: {
        authorization: `Bearer ${adminSessionToken}`,
        origin: 'https://zoyalive.vercel.app',
      },
      body: {
        action: 'restore_device',
        deviceId: httpAdminRebind.json?.license?.lastUnboundDeviceId,
        expectedDeviceModel: 'Realme P1 5G',
        reason: 'Restored verified owner Realme P1 5G device binding',
      },
    });
    assert.equal(httpAdminRestore.statusCode, 200, 'HTTP Admin Restore Owner Device action must succeed on Confirm');
    assert.equal(httpAdminRestore.json?.license?.status, 'active');
    assert.equal(httpAdminRestore.json?.license?.linkedDevice?.deviceId, realmeP1Device.deviceId);
    assert.equal(httpAdminRestore.json?.license?.linkedDevice?.deviceModel, 'Realme P1 5G');

    // Action B: Confirm Revoke License via POST /api/admin/licenses/:id (tested on Bob's license)
    const httpAdminRevoke = await invokeApi({
      method: 'POST',
      url: `/api/admin/licenses/${bobLicId}`,
      headers: {
        authorization: `Bearer ${adminSessionToken}`,
        origin: 'https://zoyalive.vercel.app',
      },
      body: {
        action: 'revoke',
        reason: 'Revoked by administrator',
      },
    });
    assert.equal(httpAdminRevoke.statusCode, 200, 'HTTP Admin Revoke License action must succeed on Confirm');
    assert.equal(httpAdminRevoke.json?.license?.status, 'revoked');

    // 7d-bis. Verify "realme RMX3870" (Android hardware identifier for Realme P1 5G) audit history normalization & restoration
    const { normalizeCanonicalOwnerDeviceModel } = await import(
      '../src/components/admin/LicenseManager'
    );
    assert.equal(normalizeCanonicalOwnerDeviceModel('realme RMX3870'), 'Realme P1 5G');
    assert.equal(normalizeCanonicalOwnerDeviceModel('RMX3870'), 'Realme P1 5G');
    assert.equal(normalizeCanonicalOwnerDeviceModel('Realme P1 5G'), 'Realme P1 5G');
    assert.equal(normalizeCanonicalOwnerDeviceModel('realme RMX3871'), 'realme RMX3871');
    assert.equal(normalizeCanonicalOwnerDeviceModel('Nothing Phone (2)'), 'Nothing Phone (2)');

    // Create a second owner license activated with Android raw model "realme RMX3870", unbind it, and restore it
    const ownerRmxLicCreate = await createLifetimeLicense(
      {
        customerName: 'Riyajul Ansari',
        customerEmail: 'riyajulansari113b@gmail.com',
        licenseType: 'Lifetime',
      },
      adminUser
    );
    assert.equal(ownerRmxLicCreate.success, true);
    const ownerRmxLicId = ownerRmxLicCreate.success ? ownerRmxLicCreate.license.id : '';
    const ownerRmxLicKey = ownerRmxLicCreate.success ? ownerRmxLicCreate.generatedKey : '';
    const rmx3870AndroidDevice = {
      deviceId: 'android_rmx3870_owner_hardware_id_01',
      deviceModel: 'realme RMX3870',
      androidVersion: 'Android 14',
      appVersion: '2.7.0',
    };

    const actOwnerRmx = await invokeApi({
      method: 'POST',
      url: '/api/licenses/activate',
      body: { licenseKey: ownerRmxLicKey, deviceInfo: rmx3870AndroidDevice },
    });
    assert.equal(actOwnerRmx.statusCode, 200);
    assert.equal(actOwnerRmx.json?.license?.linkedDevice?.deviceModel, 'realme RMX3870');

    const unbindOwnerRmx = await rebindLicenseDeviceByAdmin(
      ownerRmxLicId,
      { reason: 'Unbind realme RMX3870 to test hardware model normalization' },
      adminUser
    );
    assert.equal(unbindOwnerRmx.success, true);
    if (unbindOwnerRmx.success) {
      assert.equal(unbindOwnerRmx.license.status, 'unactivated');
      assert.equal(unbindOwnerRmx.license.lastUnboundDeviceId, rmx3870AndroidDevice.deviceId);
      const rmxDiagnosis = diagnoseOwnerDeviceRestorationEligibility(unbindOwnerRmx.license as any);
      assert.equal(rmxDiagnosis.isCanonicalOwner, true);
      assert.equal(
        rmxDiagnosis.eligible,
        true,
        'Owner license with "realme RMX3870" audit entry must be eligible for Restore Owner Device (Realme P1 5G)'
      );
      assert.equal(rmxDiagnosis.auditCorroboratedModel, 'Realme P1 5G');
      assert.equal(rmxDiagnosis.rawAuditDeviceModel, 'realme RMX3870');
      assert.equal(isEligibleForOwnerDeviceRestoration(unbindOwnerRmx.license as any), true);
    }

    const httpAdminRestoreRmx = await invokeApi({
      method: 'POST',
      url: `/api/admin/licenses/${ownerRmxLicId}`,
      headers: {
        authorization: `Bearer ${adminSessionToken}`,
        origin: 'https://zoyalive.vercel.app',
      },
      body: {
        action: 'restore_device',
        deviceId: rmx3870AndroidDevice.deviceId,
        expectedDeviceModel: 'Realme P1 5G',
        reason: 'Restored verified owner Realme P1 5G (realme RMX3870) device binding',
      },
    });
    assert.equal(
      httpAdminRestoreRmx.statusCode,
      200,
      'Backend restore_device must accept audit-corroborated "realme RMX3870" as canonical owner Realme P1 5G'
    );
    assert.equal(httpAdminRestoreRmx.json?.license?.status, 'active');
    assert.equal(
      httpAdminRestoreRmx.json?.license?.linkedDevice?.deviceId,
      rmx3870AndroidDevice.deviceId
    );
    assert.equal(httpAdminRestoreRmx.json?.license?.linkedDevice?.deviceModel, 'Realme P1 5G');
    assert.equal(
      httpAdminRestoreRmx.json?.license?.auditLog?.some((e: any) =>
        String(e.details || '').includes('realme RMX3870')
      ),
      true,
      'Original "realme RMX3870" audit entries must be preserved intact'
    );

    // 7e. Verify server/compiledApiHandler.js accurately reflects latest source implementations
    const compiledBundleSource = fs.readFileSync(
      path.resolve(process.cwd(), 'server/compiledApiHandler.js'),
      'utf-8'
    );
    assert.equal(
      compiledBundleSource.includes('/api/account/license/unbind') &&
        compiledBundleSource.includes('unbindLicenseDeviceForUser') &&
        compiledBundleSource.includes('buildUnboundLicenseMutation'),
      true,
      'compiledApiHandler.js must include POST /api/account/license/unbind, unbindLicenseDeviceForUser, and shared buildUnboundLicenseMutation'
    );
    assert.equal(
      compiledBundleSource.includes('USER_UNBIND_DISABLED'),
      false,
      'compiledApiHandler.js must not block owner device unlink with USER_UNBIND_DISABLED'
    );
    assert.equal(
      compiledBundleSource.includes('restore_device'),
      true,
      'compiledApiHandler.js must include restore_device action'
    );
    assert.equal(
      compiledBundleSource.includes('restoreOwnerDeviceBindingByAdmin'),
      true,
      'compiledApiHandler.js must include restoreOwnerDeviceBindingByAdmin'
    );
    assert.equal(
      compiledBundleSource.includes('/api/licenses/jwks'),
      true,
      'compiledApiHandler.js must include GET /api/licenses/jwks'
    );
    assert.equal(
      compiledBundleSource.includes('CANONICAL_OWNER_DEVICE_MODEL = "Realme P1 5G"'),
      true,
      'compiledApiHandler.js must include exact Realme P1 5G device model enforcement'
    );

    console.log('PASS 13: User Dashboard Unlink This Device + Unlink Android Device? confirmation dialog, website Sign Out separation, Admin Unbind/Rebind/Revoke/Restore flows & compiled bundle sync verified.');

    console.log('\nALL 13 STAGE 1, STAGE 2, USER SELF-SERVICE DEVICE UNLINK, LOGOUT, ADMIN UNBIND, FCM & OWNER RESTORATION TESTS PASSED!');
  } finally {
    setLicenseFcmSenderForTesting(null);
    setGoogleJwksProviderForTests(null);
    setServerFirestoreTestAdapter(null);
    clearLicenseInMemoryCache();
    resetRateLimits();
    for (const [k, v] of Object.entries(origEnv)) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
  }
}

runTests().catch((err) => {
  console.error('\nTEST FAILED:', err);
  process.exit(1);
});
