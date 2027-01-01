import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as nodeUserAuth from '../server/userAuth';
import {
  clearWorkerGoogleJwksCache,
  setWorkerGoogleJwksProviderForTests,
  sealOAuthTransaction as workerSealOAuthTransaction,
  unsealOAuthTransaction as workerUnsealOAuthTransaction,
  signSessionCookieValue as workerSignSessionCookieValue,
  verifySignedSessionCookieValue as workerVerifySignedSessionCookieValue,
  hashSessionId as workerHashSessionId,
  verifyGoogleIdToken as workerVerifyGoogleIdToken,
  type WorkerJwkKey,
} from '../server/worker/auth/crypto';
import {
  OAUTH_TX_COOKIE_NAME,
  USER_SESSION_COOKIE_NAME,
  resolveWorkerRequestOrigin,
} from '../server/worker/auth/userAuth';
import type { WorkerFirestoreAdapter } from '../server/worker/firestore/adapter';
import { resetWorkerRateLimits } from '../server/worker/rateLimit';
import { handleWorkerApiRequest } from '../server/worker/router';
import type { WorkerEnv, WorkerExecutionContext } from '../server/worker/types';

function createMockWorkerFirestoreAdapter(): {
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
      return fn({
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
        delete(collectionName, docId) {
          getCol(collectionName).delete(docId);
        },
      });
    },
  };

  return { adapter, collections };
}

function getSetCookies(headers: Headers): string[] {
  const anyHeaders = headers as Headers & { getSetCookie?: () => string[] };
  if (typeof anyHeaders.getSetCookie === 'function') {
    return anyHeaders.getSetCookie();
  }
  const single = headers.get('set-cookie');
  return single ? [single] : [];
}

function extractCookiePair(setCookies: string[], name: string): string | null {
  const match = setCookies.find((c) => c.startsWith(`${name}=`));
  return match ? match.split(';')[0] : null;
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

async function runTests(): Promise<void> {
  console.log('Running Phase 1C Cloudflare Worker Authentication & Session Tests...\n');

  resetWorkerRateLimits();
  clearWorkerGoogleJwksCache();
  setWorkerGoogleJwksProviderForTests(null);

  const sessionSecret = crypto.randomBytes(32).toString('hex');
  const { adapter, collections } = createMockWorkerFirestoreAdapter();

  let fakeNowMs = 1797000000 * 1000;
  const waitUntilPromises: Promise<unknown>[] = [];
  const mockCtx: WorkerExecutionContext = {
    waitUntil(promise) {
      waitUntilPromises.push(promise);
    },
  };

  const baseEnv: WorkerEnv = {
    GOOGLE_CLIENT_ID: 'worker-client-id.apps.googleusercontent.com',
    GOOGLE_CLIENT_SECRET: 'worker-client-secret-value-never-exposed',
    SESSION_SECRET: sessionSecret,
    PUBLIC_SITE_URL: 'https://zoya.voicehq.workers.dev',
  };
  assert.equal(resolveWorkerRequestOrigin(new Request('about:blank'), {}), 'https://zoya.voicehq.workers.dev');

  // Generate RSA keypairs for Google OIDC JWKS verification + key rotation test
  const rsaKey1 = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const rsaKey2 = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk1: WorkerJwkKey = {
    ...(rsaKey1.publicKey.export({ format: 'jwk' }) as WorkerJwkKey),
    kid: 'google-kid-1',
    alg: 'RS256',
    use: 'sig',
  };
  const jwk2: WorkerJwkKey = {
    ...(rsaKey2.publicKey.export({ format: 'jwk' }) as WorkerJwkKey),
    kid: 'google-kid-2',
    alg: 'RS256',
    use: 'sig',
  };

  // -----------------------------------------------------------------------
  // TEST 1: Health endpoint & unknown routes stay 404
  // -----------------------------------------------------------------------
  {
    const healthRes = await handleWorkerApiRequest(
      new Request('https://zoyalive.workers.dev/api/health'),
      baseEnv,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json() as any;
    assert.equal(healthJson.phase, 'free-tier-github-stream');
    assert.equal(healthJson.capabilities.userAuthSession, true);
    assert.equal(healthJson.capabilities.adminAuth, true);
    assert.equal(healthJson.capabilities.githubReleases, true);

    for (const nonexistentPath of [
      '/api/does-not-exist',
      '/api/admin/unknown-action',
      '/api/releases/unknown',
    ]) {
      const res = await handleWorkerApiRequest(
        new Request(`https://zoyalive.workers.dev${nonexistentPath}`),
        baseEnv,
        mockCtx,
        { firestore: adapter }
      );
      assert.equal(
        res.status === 404 || res.status === 401,
        true,
        `${nonexistentPath} must return 404 (or 401 when behind /api/admin auth guard)`
      );
    }
    const true404 = await handleWorkerApiRequest(
      new Request('https://zoyalive.workers.dev/api/does-not-exist'),
      baseEnv,
      mockCtx,
      { firestore: adapter }
    );
    assert.equal(true404.status, 404);
    console.log('  ✓ Test 1: /api/health reports 1e-full-api and unknown routes return 404.');
  }

  // -----------------------------------------------------------------------
  // TEST 2: Node <-> Worker Crypto Interoperability (AES-256-GCM, HMAC, SHA-256)
  // -----------------------------------------------------------------------
  {
    const txPayload = {
      state: 'state_abc_1234567890123456789012345678',
      nonce: 'nonce_abc_1234567890123456789012345678',
      codeVerifier: 'verifier_abc_1234567890123456789012345678',
      redirectUri: 'https://zoya.voicehq.workers.dev/api/auth/google/callback',
      mode: 'redirect' as const,
      createdAt: Math.floor(fakeNowMs / 1000),
      exp: Math.floor(Date.now() / 1000) + 600,
    };

    const nodeSealed = nodeUserAuth.sealOAuthTransaction(txPayload, sessionSecret);
    const workerUnsealedFromNode = await workerUnsealOAuthTransaction(nodeSealed, sessionSecret);
    assert.deepEqual(workerUnsealedFromNode, txPayload);

    const workerSealed = await workerSealOAuthTransaction(txPayload, sessionSecret);
    const nodeUnsealedFromWorker = nodeUserAuth.unsealOAuthTransaction(workerSealed, sessionSecret);
    assert.deepEqual(nodeUnsealedFromWorker, txPayload);

    const sampleSessionId = 'sess_id_12345678901234567890123456789012';
    const nodeSignedCookie = nodeUserAuth.signSessionCookieValue(sampleSessionId, sessionSecret);
    const workerSignedCookie = await workerSignSessionCookieValue(sampleSessionId, sessionSecret);
    assert.equal(workerSignedCookie, nodeSignedCookie);
    assert.equal(
      await workerVerifySignedSessionCookieValue(nodeSignedCookie, sessionSecret),
      sampleSessionId
    );
    assert.equal(
      nodeUserAuth.verifySignedSessionCookieValue(workerSignedCookie, sessionSecret),
      sampleSessionId
    );
    assert.equal(
      await workerHashSessionId(sampleSessionId),
      nodeUserAuth.hashSessionId(sampleSessionId)
    );
    console.log('  ✓ Test 2: Full cryptographic wire compatibility with Node server/userAuth.ts verified.');
  }

  // -----------------------------------------------------------------------
  // TEST 3: Unconfigured OAuth fails closed (503 / redirect) with zero wildcard CORS
  // -----------------------------------------------------------------------
  {
    const unconfJson = await handleWorkerApiRequest(
      new Request('https://zoyalive.workers.dev/api/auth/google/start?format=json', {
        headers: { Origin: 'https://evil.example' },
      }),
      {},
      mockCtx,
      { firestore: adapter }
    );
    assert.equal(unconfJson.status, 503);
    const body = await unconfJson.json() as any;
    assert.equal(body.code, 'OAUTH_NOT_CONFIGURED');
    assert.equal(unconfJson.headers.get('access-control-allow-origin'), null);

    const unconfRedirect = await handleWorkerApiRequest(
      new Request('https://zoyalive.workers.dev/api/auth/google/start'),
      {},
      mockCtx,
      { firestore: adapter }
    );
    assert.equal(unconfRedirect.status, 302);
    assert.equal(unconfRedirect.headers.get('location'), '/?auth_error=oauth_not_configured');

    const unconfSession = await handleWorkerApiRequest(
      new Request('https://zoyalive.workers.dev/api/auth/session'),
      {},
      mockCtx,
      { firestore: adapter }
    );
    assert.equal(unconfSession.status, 200);
    const sJson = await unconfSession.json() as any;
    assert.equal(sJson.authenticated, false);
    assert.equal(sJson.oauthConfigured, false);
    console.log('  ✓ Test 3: Unconfigured OAuth fails closed with no wildcard CORS.');
  }

  // -----------------------------------------------------------------------
  // TEST 4: Login initiation (redirect & popup modes, PKCE, AES-GCM tx cookie flags)
  // -----------------------------------------------------------------------
  let capturedState = '';
  let capturedNonce = '';
  let capturedVerifier = '';
  let txCookiePair = '';
  {
    const startJsonRes = await handleWorkerApiRequest(
      new Request('https://zoyalive.workers.dev/api/auth/google/start?mode=redirect&format=json', {
        headers: { Origin: 'https://zoyalive.workers.dev' },
      }),
      baseEnv,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(startJsonRes.status, 200);
    assert.equal(startJsonRes.headers.get('access-control-allow-origin'), 'https://zoyalive.workers.dev');
    assert.equal(startJsonRes.headers.get('access-control-allow-credentials'), 'true');
    assert.ok(String(startJsonRes.headers.get('cache-control')).includes('no-store'));

    const startJson = await startJsonRes.json() as any;
    assert.equal(startJson.success, true);
    assert.equal(startJson.mode, 'redirect');

    const authUrl = new URL(startJson.authorizationUrl);
    assert.equal(authUrl.origin, 'https://accounts.google.com');
    assert.equal(authUrl.pathname, '/o/oauth2/v2/auth');
    assert.equal(authUrl.searchParams.get('client_id'), baseEnv.GOOGLE_CLIENT_ID);
    assert.equal(
      authUrl.searchParams.get('redirect_uri'),
      'https://zoyalive.workers.dev/api/auth/google/callback'
    );
    assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
    capturedState = authUrl.searchParams.get('state') || '';
    capturedNonce = authUrl.searchParams.get('nonce') || '';
    assert.ok(capturedState.length >= 32);
    assert.ok(capturedNonce.length >= 32);

    const setCookies = getSetCookies(startJsonRes.headers);
    const rawTxCookie = setCookies.find((c) => c.startsWith(`${OAUTH_TX_COOKIE_NAME}=`))!;
    assert.ok(rawTxCookie);
    assert.ok(rawTxCookie.includes('HttpOnly'));
    assert.ok(rawTxCookie.includes('Secure'));
    assert.ok(rawTxCookie.includes('SameSite=Lax'));
    assert.ok(rawTxCookie.includes('Max-Age=600'));

    txCookiePair = extractCookiePair(setCookies, OAUTH_TX_COOKIE_NAME)!;
    const sealedValue = txCookiePair.slice(`${OAUTH_TX_COOKIE_NAME}=`.length);
    const unsealed = await workerUnsealOAuthTransaction(sealedValue, sessionSecret, fakeNowMs);
    assert.ok(unsealed);
    assert.equal(unsealed.state, capturedState);
    assert.equal(unsealed.nonce, capturedNonce);
    capturedVerifier = unsealed.codeVerifier;

    const expectedChallenge = crypto
      .createHash('sha256')
      .update(capturedVerifier)
      .digest('base64url');
    assert.equal(authUrl.searchParams.get('code_challenge'), expectedChallenge);

    // Also test 302 redirect mode & popup mode cookie SameSite=None
    const popupRedirectRes = await handleWorkerApiRequest(
      new Request('https://zoyalive.workers.dev/api/auth/google/start?mode=popup'),
      baseEnv,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(popupRedirectRes.status, 302);
    assert.ok(
      String(popupRedirectRes.headers.get('location')).startsWith('https://accounts.google.com/o/oauth2/v2/auth?')
    );
    const popupTxCookie = getSetCookies(popupRedirectRes.headers).find((c) =>
      c.startsWith(`${OAUTH_TX_COOKIE_NAME}=`)
    )!;
    assert.ok(popupTxCookie.includes('SameSite=None'));
    assert.ok(popupTxCookie.includes('Secure'));
    console.log('  ✓ Test 4: OAuth start generates PKCE S256, AES-256-GCM tx cookie, and redirect/popup flags.');
  }

  // -----------------------------------------------------------------------
  // TEST 5: Invalid state, expired tx cookie, tampered tx cookie, access_denied
  // -----------------------------------------------------------------------
  {
    const badStateRes = await handleWorkerApiRequest(
      new Request('https://zoyalive.workers.dev/api/auth/google/callback?code=c1&state=wrong_state', {
        headers: { cookie: txCookiePair },
      }),
      baseEnv,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(badStateRes.status, 302);
    assert.equal(badStateRes.headers.get('location'), '/?auth_error=invalid_state');
    assert.ok(
      getSetCookies(badStateRes.headers).some(
        (c) => c.startsWith(`${OAUTH_TX_COOKIE_NAME}=`) && c.includes('Max-Age=0')
      )
    );

    // Tampered AES-256-GCM cookie
    const tamperedTx = `${txCookiePair.slice(0, -4)}ZZZZ`;
    const tamperedRes = await handleWorkerApiRequest(
      new Request(`https://zoyalive.workers.dev/api/auth/google/callback?code=c1&state=${capturedState}`, {
        headers: { cookie: tamperedTx },
      }),
      baseEnv,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(tamperedRes.status, 302);
    assert.equal(tamperedRes.headers.get('location'), '/?auth_error=invalid_state');

    // Expired OAuth tx cookie (+11 minutes)
    const expiredTxRes = await handleWorkerApiRequest(
      new Request(`https://zoyalive.workers.dev/api/auth/google/callback?code=c1&state=${capturedState}`, {
        headers: { cookie: txCookiePair },
      }),
      baseEnv,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs + 660 * 1000 }
    );
    assert.equal(expiredTxRes.status, 302);
    assert.equal(expiredTxRes.headers.get('location'), '/?auth_error=invalid_state');

    // Google error=access_denied
    const deniedRes = await handleWorkerApiRequest(
      new Request('https://zoyalive.workers.dev/api/auth/google/callback?error=access_denied', {
        headers: { cookie: txCookiePair },
      }),
      baseEnv,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(deniedRes.status, 302);
    assert.equal(deniedRes.headers.get('location'), '/?auth_error=access_denied');
    console.log('  ✓ Test 5: Invalid state, tampered/expired tx cookie, and access_denied handled securely.');
  }

  // -----------------------------------------------------------------------
  // TEST 6: Invalid ID tokens (JWKS WebCrypto verification + key rotation)
  // -----------------------------------------------------------------------
  {
    const nowSec = Math.floor(fakeNowMs / 1000);
    const baseClaims = {
      iss: 'https://accounts.google.com',
      aud: baseEnv.GOOGLE_CLIENT_ID,
      sub: '108294827162534192837',
      email: 'alice@example.com',
      email_verified: true,
      name: 'Alice Worker',
      picture: 'https://lh3.googleusercontent.com/a/alice',
      nonce: capturedNonce,
      iat: nowSec - 10,
      exp: nowSec + 3600,
    };

    let jwksFetchCount = 0;
    const jwksFetch: typeof fetch = async (input) => {
      assert.equal(String(input), 'https://www.googleapis.com/oauth2/v3/certs');
      jwksFetchCount += 1;
      return new Response(
        JSON.stringify({ keys: jwksFetchCount === 1 ? [jwk1] : [jwk1, jwk2] }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': 'public, max-age=300',
          },
        }
      );
    };

    clearWorkerGoogleJwksCache();
    const validTok = signTestRs256Jwt(
      rsaKey1.privateKey,
      { alg: 'RS256', kid: 'google-kid-1', typ: 'JWT' },
      baseClaims
    );
    const verified = await workerVerifyGoogleIdToken(
      validTok,
      baseEnv.GOOGLE_CLIENT_ID!,
      capturedNonce,
      { fetchFn: jwksFetch, nowMs: fakeNowMs }
    );
    assert.equal(verified.sub, baseClaims.sub);
    assert.equal(verified.email, 'alice@example.com');
    assert.equal(jwksFetchCount, 1);

    // Key rotation: unknown kid-2 triggers single JWKS refresh and succeeds
    const rotatedTok = signTestRs256Jwt(
      rsaKey2.privateKey,
      { alg: 'RS256', kid: 'google-kid-2' },
      baseClaims
    );
    const verifiedRotated = await workerVerifyGoogleIdToken(
      rotatedTok,
      baseEnv.GOOGLE_CLIENT_ID!,
      capturedNonce,
      { fetchFn: jwksFetch, nowMs: fakeNowMs }
    );
    assert.equal(verifiedRotated.sub, baseClaims.sub);
    assert.equal(jwksFetchCount, 2);

    // Expired ID token
    await assert.rejects(
      () =>
        workerVerifyGoogleIdToken(
          signTestRs256Jwt(
            rsaKey1.privateKey,
            { alg: 'RS256', kid: 'google-kid-1' },
            { ...baseClaims, exp: nowSec - 120 }
          ),
          baseEnv.GOOGLE_CLIENT_ID!,
          capturedNonce,
          { fetchFn: jwksFetch, nowMs: fakeNowMs }
        ),
      /expired/i
    );

    // Wrong audience
    await assert.rejects(
      () =>
        workerVerifyGoogleIdToken(
          signTestRs256Jwt(
            rsaKey1.privateKey,
            { alg: 'RS256', kid: 'google-kid-1' },
            { ...baseClaims, aud: 'other-client.apps.googleusercontent.com' }
          ),
          baseEnv.GOOGLE_CLIENT_ID!,
          capturedNonce,
          { fetchFn: jwksFetch, nowMs: fakeNowMs }
        ),
      /audience/i
    );

    // Tampered signature
    const badSigParts = validTok.split('.');
    badSigParts[2] = badSigParts[2].slice(0, -4) + 'AAAA';
    await assert.rejects(
      () =>
        workerVerifyGoogleIdToken(
          badSigParts.join('.'),
          baseEnv.GOOGLE_CLIENT_ID!,
          capturedNonce,
          { fetchFn: jwksFetch, nowMs: fakeNowMs }
        ),
      /signature/i
    );

    // Callback rejects invalid ID token cleanly
    const badTokenCallbackRes = await handleWorkerApiRequest(
      new Request(
        `https://zoyalive.workers.dev/api/auth/google/callback?code=bad_tok_code&state=${capturedState}`,
        { headers: { cookie: txCookiePair } }
      ),
      baseEnv,
      mockCtx,
      {
        firestore: adapter,
        nowMsFn: () => fakeNowMs,
        fetchFn: async (input) => {
          const u = String(input);
          if (u === 'https://oauth2.googleapis.com/token') {
            return new Response(JSON.stringify({ id_token: badSigParts.join('.') }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return jwksFetch(input);
        },
      }
    );
    assert.equal(badTokenCallbackRes.status, 302);
    assert.equal(badTokenCallbackRes.headers.get('location'), '/?auth_error=verification_failed');
    console.log('  ✓ Test 6: WebCrypto RS256 JWKS verification, key rotation, and invalid ID token rejection passed.');
  }

  // -----------------------------------------------------------------------
  // TEST 7: Full OAuth Callback -> User Upsert -> Session Creation -> Validation
  // -----------------------------------------------------------------------
  let aliceSessionCookiePair = '';
  {
    const nowSec = Math.floor(fakeNowMs / 1000);
    const idToken = signTestRs256Jwt(
      rsaKey1.privateKey,
      { alg: 'RS256', kid: 'google-kid-1', typ: 'JWT' },
      {
        iss: 'https://accounts.google.com',
        aud: baseEnv.GOOGLE_CLIENT_ID,
        sub: '108294827162534192837',
        email: 'alice@example.com',
        email_verified: true,
        name: 'Alice Zoya',
        picture: 'https://lh3.googleusercontent.com/a/alice',
        nonce: capturedNonce,
        iat: nowSec - 5,
        exp: nowSec + 3600,
      }
    );

    let tokenExchangeVerified = false;
    const oauthFetch: typeof fetch = async (input, init) => {
      const u = String(input);
      if (u === 'https://oauth2.googleapis.com/token') {
        assert.equal(init?.method, 'POST');
        const params = new URLSearchParams(String(init?.body || ''));
        assert.equal(params.get('code'), 'good_auth_code_123');
        assert.equal(params.get('code_verifier'), capturedVerifier);
        assert.equal(params.get('client_id'), baseEnv.GOOGLE_CLIENT_ID);
        assert.equal(params.get('client_secret'), baseEnv.GOOGLE_CLIENT_SECRET);
        assert.equal(
          params.get('redirect_uri'),
          'https://zoyalive.workers.dev/api/auth/google/callback'
        );
        tokenExchangeVerified = true;
        return new Response(JSON.stringify({ id_token: idToken }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u === 'https://www.googleapis.com/oauth2/v3/certs') {
        return new Response(JSON.stringify({ keys: [jwk1] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected fetch URL: ${u}`);
    };

    const callbackRes = await handleWorkerApiRequest(
      new Request(
        `https://zoyalive.workers.dev/api/auth/google/callback?code=good_auth_code_123&state=${capturedState}`,
        {
          headers: {
            cookie: txCookiePair,
            'user-agent': 'ZoyaWorkerTest/1.0',
          },
        }
      ),
      baseEnv,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs, fetchFn: oauthFetch }
    );

    assert.equal(tokenExchangeVerified, true);
    assert.equal(callbackRes.status, 302);
    assert.equal(callbackRes.headers.get('location'), '/account');

    const cookiesSet = getSetCookies(callbackRes.headers);
    assert.ok(
      cookiesSet.some((c) => c.startsWith(`${OAUTH_TX_COOKIE_NAME}=`) && c.includes('Max-Age=0'))
    );
    const rawSessionCookie = cookiesSet.find((c) => c.startsWith(`${USER_SESSION_COOKIE_NAME}=`))!;
    assert.ok(rawSessionCookie);
    assert.ok(rawSessionCookie.includes('HttpOnly'));
    assert.ok(rawSessionCookie.includes('Secure'));
    assert.ok(rawSessionCookie.includes('SameSite=Lax'));
    assert.ok(rawSessionCookie.includes('Max-Age=604800'));

    aliceSessionCookiePair = extractCookiePair(cookiesSet, USER_SESSION_COOKIE_NAME)!;

    // Verify Firestore records match exact schema
    const userDoc = collections.get('users')?.get('108294827162534192837');
    assert.ok(userDoc);
    assert.equal(userDoc.email, 'alice@example.com');
    assert.equal(userDoc.provider, 'google');
    assert.equal(collections.get('user_sessions')?.size, 1);
    const savedSession = Array.from(collections.get('user_sessions')!.values())[0];
    assert.equal(savedSession.userSub, '108294827162534192837');
    assert.equal(savedSession.revoked, false);
    assert.ok(typeof savedSession.userAgentHash === 'string' && savedSession.userAgentHash.length === 32);

    // Verify GET /api/auth/session validates session and never exposes secrets
    const sessionRes = await handleWorkerApiRequest(
      new Request('https://zoyalive.workers.dev/api/auth/session', {
        headers: { cookie: aliceSessionCookiePair },
      }),
      baseEnv,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(sessionRes.status, 200);
    const sessionJson = await sessionRes.json() as any;
    assert.equal(sessionJson.authenticated, true);
    assert.equal(sessionJson.oauthConfigured, true);
    assert.equal(sessionJson.user.id, '108294827162534192837');
    assert.equal(sessionJson.user.email, 'alice@example.com');
    assert.equal(JSON.stringify(sessionJson).includes(sessionSecret), false);
    assert.equal(JSON.stringify(sessionJson).includes(baseEnv.GOOGLE_CLIENT_SECRET!), false);

    // Storage outage during GET /api/auth/session must NOT wipe user's session cookie
    const outageSessionRes = await handleWorkerApiRequest(
      new Request('https://zoyalive.workers.dev/api/auth/session', {
        headers: { cookie: aliceSessionCookiePair },
      }),
      baseEnv,
      mockCtx,
      { firestore: null, nowMsFn: () => fakeNowMs }
    );
    assert.equal(outageSessionRes.status, 200);
    assert.equal((await outageSessionRes.json() as any).authenticated, false);
    assert.equal(getSetCookies(outageSessionRes.headers).length, 0);

    // Popup mode callback returns safe HTML postMessage bridge
    const popupStart = await handleWorkerApiRequest(
      new Request('https://zoyalive.workers.dev/api/auth/google/start?mode=popup&format=json'),
      baseEnv,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs + 1000 }
    );
    const popupStartJson = await popupStart.json() as any;
    const popupState = new URL(popupStartJson.authorizationUrl).searchParams.get('state')!;
    const popupNonce = new URL(popupStartJson.authorizationUrl).searchParams.get('nonce')!;
    const popupTxPair = extractCookiePair(getSetCookies(popupStart.headers), OAUTH_TX_COOKIE_NAME)!;
    const popupIdToken = signTestRs256Jwt(
      rsaKey1.privateKey,
      { alg: 'RS256', kid: 'google-kid-1' },
      {
        iss: 'https://accounts.google.com',
        aud: baseEnv.GOOGLE_CLIENT_ID,
        sub: '108294827162534192837',
        email: 'alice@example.com',
        email_verified: true,
        name: 'Alice Updated Name',
        nonce: popupNonce,
        iat: nowSec,
        exp: nowSec + 3600,
      }
    );
    const popupCallbackRes = await handleWorkerApiRequest(
      new Request(
        `https://zoyalive.workers.dev/api/auth/google/callback?code=popup_code&state=${popupState}`,
        { headers: { cookie: popupTxPair } }
      ),
      baseEnv,
      mockCtx,
      {
        firestore: adapter,
        nowMsFn: () => fakeNowMs + 2000,
        fetchFn: async (input) => {
          if (String(input) === 'https://oauth2.googleapis.com/token') {
            return new Response(JSON.stringify({ id_token: popupIdToken }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return new Response(JSON.stringify({ keys: [jwk1] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        },
      }
    );
    assert.equal(popupCallbackRes.status, 200);
    assert.ok(String(popupCallbackRes.headers.get('content-type')).includes('text/html'));
    const popupHtml = await popupCallbackRes.text();
    assert.ok(popupHtml.includes('ZOYA_AUTH_COMPLETE'));
    assert.ok(popupHtml.includes('window.location.origin'));
    // Same Google sub preserved original createdAt with zero duplicate user doc
    assert.equal(collections.get('users')?.size, 1);
    assert.equal(
      collections.get('users')?.get('108294827162534192837')?.createdAt,
      userDoc.createdAt
    );
    assert.equal(
      collections.get('users')?.get('108294827162534192837')?.name,
      'Alice Updated Name'
    );
    console.log('  ✓ Test 7: OAuth callback (redirect + popup), user upsert, and session validation passed.');
  }

  // -----------------------------------------------------------------------
  // TEST 8: Expired session cleanup, tampered cookie & Logout CSRF protection
  // -----------------------------------------------------------------------
  {
    // Tampered session cookie clears cookie and returns authenticated: false
    const badCookieRes = await handleWorkerApiRequest(
      new Request('https://zoyalive.workers.dev/api/auth/session', {
        headers: { cookie: `${aliceSessionCookiePair}tampered` },
      }),
      baseEnv,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(badCookieRes.status, 200);
    assert.equal((await badCookieRes.json() as any).authenticated, false);
    assert.ok(
      getSetCookies(badCookieRes.headers).some(
        (c) => c.startsWith(`${USER_SESSION_COOKIE_NAME}=`) && c.includes('Max-Age=0')
      )
    );

    // Expired session (8 days later) fails validation, clears cookie, and deletes doc via waitUntil
    waitUntilPromises.length = 0;
    const expiredSessionRes = await handleWorkerApiRequest(
      new Request('https://zoyalive.workers.dev/api/auth/session', {
        headers: { cookie: aliceSessionCookiePair },
      }),
      baseEnv,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs + 8 * 24 * 60 * 60 * 1000 }
    );
    assert.equal(expiredSessionRes.status, 200);
    assert.equal((await expiredSessionRes.json() as any).authenticated, false);
    assert.ok(
      getSetCookies(expiredSessionRes.headers).some(
        (c) => c.startsWith(`${USER_SESSION_COOKIE_NAME}=`) && c.includes('Max-Age=0')
      )
    );
    await Promise.all(waitUntilPromises);
    // Only the popup session remains (the redirect session was expired & cleaned up)
    assert.equal(collections.get('user_sessions')?.size, 1);

    // Take the remaining popup session and test Logout CSRF + invalidation
    const remainingHash = Array.from(collections.get('user_sessions')!.keys())[0];
    const activeSessionRaw = Array.from(collections.get('user_sessions')!.values())[0];
    assert.equal(activeSessionRaw.revoked, false);

    // Create a fresh session for logout test via callback or direct cookie check
    const logoutStart = await handleWorkerApiRequest(
      new Request('https://zoyalive.workers.dev/api/auth/google/start?format=json'),
      baseEnv,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    const logoutStartJson = await logoutStart.json() as any;
    const lState = new URL(logoutStartJson.authorizationUrl).searchParams.get('state')!;
    const lNonce = new URL(logoutStartJson.authorizationUrl).searchParams.get('nonce')!;
    const lTxPair = extractCookiePair(getSetCookies(logoutStart.headers), OAUTH_TX_COOKIE_NAME)!;
    const nowSec = Math.floor(fakeNowMs / 1000);
    const lIdToken = signTestRs256Jwt(
      rsaKey1.privateKey,
      { alg: 'RS256', kid: 'google-kid-1' },
      {
        iss: 'https://accounts.google.com',
        aud: baseEnv.GOOGLE_CLIENT_ID,
        sub: '108294827162534192837',
        email: 'alice@example.com',
        email_verified: true,
        name: 'Alice Zoya',
        nonce: lNonce,
        iat: nowSec,
        exp: nowSec + 3600,
      }
    );
    const lCallback = await handleWorkerApiRequest(
      new Request(
        `https://zoyalive.workers.dev/api/auth/google/callback?code=c_logout&state=${lState}`,
        { headers: { cookie: lTxPair } }
      ),
      baseEnv,
      mockCtx,
      {
        firestore: adapter,
        nowMsFn: () => fakeNowMs,
        fetchFn: async (input) => {
          if (String(input) === 'https://oauth2.googleapis.com/token') {
            return new Response(JSON.stringify({ id_token: lIdToken }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return new Response(JSON.stringify({ keys: [jwk1] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        },
      }
    );
    const freshCookiePair = extractCookiePair(
      getSetCookies(lCallback.headers),
      USER_SESSION_COOKIE_NAME
    )!;

    // Cross-origin logout blocked with 403 CSRF_ORIGIN_MISMATCH (even with spoofed X-Forwarded-Host)
    const csrfLogout = await handleWorkerApiRequest(
      new Request('https://zoyalive.workers.dev/api/auth/logout', {
        method: 'POST',
        headers: {
          cookie: freshCookiePair,
          origin: 'https://evil-attacker.example',
          'x-forwarded-host': 'evil-attacker.example',
        },
      }),
      baseEnv,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(csrfLogout.status, 403);
    assert.equal((await csrfLogout.json() as any).code, 'CSRF_ORIGIN_MISMATCH');

    // Same-origin logout succeeds, deletes Firestore session & blocks replay
    const okLogout = await handleWorkerApiRequest(
      new Request('https://zoyalive.workers.dev/api/auth/logout', {
        method: 'POST',
        headers: {
          cookie: freshCookiePair,
          origin: 'https://zoyalive.workers.dev',
        },
      }),
      baseEnv,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(okLogout.status, 200);
    assert.ok(
      getSetCookies(okLogout.headers).some(
        (c) => c.startsWith(`${USER_SESSION_COOKIE_NAME}=`) && c.includes('Max-Age=0')
      )
    );
    assert.equal(collections.get('user_sessions')?.has(remainingHash), true);
    assert.equal(collections.get('user_sessions')?.size, 1);

    const replayAfterLogout = await handleWorkerApiRequest(
      new Request('https://zoyalive.workers.dev/api/auth/session', {
        headers: { cookie: freshCookiePair },
      }),
      baseEnv,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal((await replayAfterLogout.json() as any).authenticated, false);

    // Wrong HTTP method returns 405
    const wrongMethodRes = await handleWorkerApiRequest(
      new Request('https://zoyalive.workers.dev/api/auth/logout', { method: 'GET' }),
      baseEnv,
      mockCtx,
      { firestore: adapter }
    );
    assert.equal(wrongMethodRes.status, 405);
    console.log('  ✓ Test 8: Expired session cleanup, tampered cookie rejection, CSRF protection & logout passed.');
  }

  // -----------------------------------------------------------------------
  // TEST 9: Rate limiting on /api/auth/google/start
  // -----------------------------------------------------------------------
  {
    resetWorkerRateLimits();
    for (let i = 0; i < 30; i++) {
      const res = await handleWorkerApiRequest(
        new Request('https://zoyalive.workers.dev/api/auth/google/start?format=json', {
          headers: { 'cf-connecting-ip': '203.0.113.50' },
        }),
        baseEnv,
        mockCtx,
        { firestore: adapter, nowMsFn: () => fakeNowMs }
      );
      assert.equal(res.status, 200);
    }
    const limited = await handleWorkerApiRequest(
      new Request('https://zoyalive.workers.dev/api/auth/google/start?format=json', {
        headers: { 'cf-connecting-ip': '203.0.113.50' },
      }),
      baseEnv,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(limited.status, 429);
    assert.equal((await limited.json() as any).code, 'RATE_LIMITED');
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);
    console.log('  ✓ Test 9: Worker sliding-window rate limiting on OAuth start verified.');
  }

  // -----------------------------------------------------------------------
  // TEST 10: Mobile viewport meta tag & allowlisted returnTo preservation
  // -----------------------------------------------------------------------
  {
    resetWorkerRateLimits();
    const {
      buildPopupCallbackHtml,
      sanitizeOAuthReturnTo,
      PURCHASE_RESUME_RETURN_TO,
    } = await import('../server/worker/auth/userAuth');

    // Open-redirect protection: only strict allowlisted relative paths accepted
    assert.equal(sanitizeOAuthReturnTo(PURCHASE_RESUME_RETURN_TO), PURCHASE_RESUME_RETURN_TO);
    assert.equal(sanitizeOAuthReturnTo('/#pricing'), '/#pricing');
    assert.equal(sanitizeOAuthReturnTo('/'), '/');
    assert.equal(sanitizeOAuthReturnTo('/account'), '/account');
    assert.equal(sanitizeOAuthReturnTo('https://evil.example/account'), null);
    assert.equal(sanitizeOAuthReturnTo('//evil.example'), null);
    assert.equal(sanitizeOAuthReturnTo('/\\evil.example'), null);
    assert.equal(sanitizeOAuthReturnTo('/arbitrary?foo=bar'), null);
    assert.equal(sanitizeOAuthReturnTo(''), null);

    // Popup HTML must include mobile viewport meta tag and honor fallbackUrl
    const mobilePopupHtml = buildPopupCallbackHtml({
      success: true,
      returnTo: PURCHASE_RESUME_RETURN_TO,
    });
    assert.ok(
      mobilePopupHtml.includes('<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />'),
      'Popup callback HTML must declare a responsive mobile viewport meta tag'
    );
    assert.ok(mobilePopupHtml.includes(JSON.stringify(PURCHASE_RESUME_RETURN_TO)));

    // Popup HTML rejects unsafe fallback URLs and falls back to /account
    const safeFallbackHtml = buildPopupCallbackHtml({
      success: true,
      returnTo: 'https://evil.example',
    });
    assert.ok(safeFallbackHtml.includes('"/account"'));

    // Redirect flow preserves /?resume_purchase=1#pricing on success and error
    const startPurchaseRes = await handleWorkerApiRequest(
      new Request(
        `https://zoyalive.workers.dev/api/auth/google/start?mode=redirect&format=json&returnTo=${encodeURIComponent(PURCHASE_RESUME_RETURN_TO)}`,
        { headers: { 'cf-connecting-ip': '203.0.113.51' } }
      ),
      baseEnv,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(startPurchaseRes.status, 200);
    const startPurchaseJson = await startPurchaseRes.json() as { authorizationUrl: string };
    const startPurchaseState = new URL(startPurchaseJson.authorizationUrl).searchParams.get('state')!;
    const startPurchaseNonce = new URL(startPurchaseJson.authorizationUrl).searchParams.get('nonce')!;
    const startPurchaseTxCookie = extractCookiePair(getSetCookies(startPurchaseRes.headers), OAUTH_TX_COOKIE_NAME)!;

    // Error redirect keeps user on #pricing with purchase resume flag
    const cancelPurchaseRes = await handleWorkerApiRequest(
      new Request(
        `https://zoyalive.workers.dev/api/auth/google/callback?error=access_denied&state=${startPurchaseState}`,
        { headers: { cookie: startPurchaseTxCookie, 'cf-connecting-ip': '203.0.113.51' } }
      ),
      baseEnv,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs + 1000 }
    );
    assert.equal(cancelPurchaseRes.status, 302);
    assert.equal(
      cancelPurchaseRes.headers.get('location'),
      '/?auth_error=access_denied&resume_purchase=1#pricing'
    );

    // Successful redirect returns straight to /?resume_purchase=1#pricing
    const purchaseIdToken = signTestRs256Jwt(
      rsaKey1.privateKey,
      { alg: 'RS256', kid: 'google-kid-1', typ: 'JWT' },
      {
        iss: 'https://accounts.google.com',
        aud: baseEnv.GOOGLE_CLIENT_ID,
        sub: '108294827162534192837',
        email: 'alice@example.com',
        email_verified: true,
        name: 'Alice Mobile',
        nonce: startPurchaseNonce,
        iat: Math.floor(fakeNowMs / 1000),
        exp: Math.floor(fakeNowMs / 1000) + 3600,
      }
    );
    const okPurchaseRes = await handleWorkerApiRequest(
      new Request(
        `https://zoyalive.workers.dev/api/auth/google/callback?code=purchase_code&state=${startPurchaseState}`,
        { headers: { cookie: startPurchaseTxCookie, 'cf-connecting-ip': '203.0.113.51' } }
      ),
      baseEnv,
      mockCtx,
      {
        firestore: adapter,
        nowMsFn: () => fakeNowMs + 2000,
        fetchFn: async (input) => {
          if (String(input) === 'https://oauth2.googleapis.com/token') {
            return new Response(JSON.stringify({ id_token: purchaseIdToken }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return new Response(JSON.stringify({ keys: [jwk1] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        },
      }
    );
    assert.equal(okPurchaseRes.status, 302);
    assert.equal(okPurchaseRes.headers.get('location'), PURCHASE_RESUME_RETURN_TO);

    // Unsafe returnTo on start is ignored and callback falls back to /account
    const unsafeStartRes = await handleWorkerApiRequest(
      new Request(
        `https://zoyalive.workers.dev/api/auth/google/start?mode=redirect&format=json&returnTo=${encodeURIComponent('https://evil.example/phish')}`,
        { headers: { 'cf-connecting-ip': '203.0.113.52' } }
      ),
      baseEnv,
      mockCtx,
      { firestore: adapter, nowMsFn: () => fakeNowMs }
    );
    assert.equal(unsafeStartRes.status, 200);
    const unsafeStartJson = await unsafeStartRes.json() as { authorizationUrl: string };
    const unsafeState = new URL(unsafeStartJson.authorizationUrl).searchParams.get('state')!;
    const unsafeNonce = new URL(unsafeStartJson.authorizationUrl).searchParams.get('nonce')!;
    const unsafeTxCookie = extractCookiePair(getSetCookies(unsafeStartRes.headers), OAUTH_TX_COOKIE_NAME)!;
    const unsafeIdToken = signTestRs256Jwt(
      rsaKey1.privateKey,
      { alg: 'RS256', kid: 'google-kid-1', typ: 'JWT' },
      {
        iss: 'https://accounts.google.com',
        aud: baseEnv.GOOGLE_CLIENT_ID,
        sub: '108294827162534192837',
        email: 'alice@example.com',
        email_verified: true,
        name: 'Alice Safe',
        nonce: unsafeNonce,
        iat: Math.floor(fakeNowMs / 1000),
        exp: Math.floor(fakeNowMs / 1000) + 3600,
      }
    );
    const unsafeCallbackRes = await handleWorkerApiRequest(
      new Request(
        `https://zoyalive.workers.dev/api/auth/google/callback?code=safe_code&state=${unsafeState}`,
        { headers: { cookie: unsafeTxCookie, 'cf-connecting-ip': '203.0.113.52' } }
      ),
      baseEnv,
      mockCtx,
      {
        firestore: adapter,
        nowMsFn: () => fakeNowMs + 2000,
        fetchFn: async (input) => {
          if (String(input) === 'https://oauth2.googleapis.com/token') {
            return new Response(JSON.stringify({ id_token: unsafeIdToken }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return new Response(JSON.stringify({ keys: [jwk1] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        },
      }
    );
    assert.equal(unsafeCallbackRes.status, 302);
    assert.equal(unsafeCallbackRes.headers.get('location'), '/account');

    console.log('  ✓ Test 10: Mobile viewport meta tag, returnTo preservation & open-redirect protection passed.');
  }

  console.log('\nALL PHASE 1C CLOUDFLARE WORKER AUTHENTICATION & SESSION TESTS PASSED!');
}

runTests().catch((err) => {
  console.error('Worker auth test suite failed:', err);
  process.exit(1);
});
