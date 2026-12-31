import assert from 'node:assert/strict';
import {
  CASHFREE_CHECKOUT_MODE,
  createCashfreeSandboxOrder,
  extractVerifiedOrderIdFromSearch,
  fetchAccountLicenseOwnership,
  fetchCashfreeOrderStatus,
  hasValidLifetimeLicenseOwnership,
  isSafePaymentOrderId,
  mapVerifiedOrderToUiState,
  normalizeIndianMobileInput,
  verifyCashfreeOrderWithBackend,
  type SafePaymentOrderView,
} from '../src/utils/cashfreeCheckout';
import type { UserLicenseSummary } from '../src/types/account';

function makeOrder(overrides?: Partial<SafePaymentOrderView>): SafePaymentOrderView {
  return {
    orderId: 'zoya_ord_1798710000000_abcdef1234',
    amount: 299,
    currency: 'INR',
    environment: 'sandbox',
    status: 'PENDING',
    paymentSessionId: 'session_sandbox_test_123',
    licenseId: null,
    maskedKey: null,
    cfPaymentId: null,
    fulfilledAt: null,
    createdAt: '2026-12-31T12:00:00.000Z',
    updatedAt: '2026-12-31T12:00:00.000Z',
    expiresAt: '2026-12-31T12:30:00.000Z',
    ...overrides,
  };
}

async function runTests() {
  let passed = 0;
  const check = async (name: string, fn: () => Promise<void> | void) => {
    await fn();
    passed += 1;
    console.log(`PASS: ${name}`);
  };

  await check('Checkout mode is locked strictly to sandbox', () => {
    assert.equal(CASHFREE_CHECKOUT_MODE, 'sandbox');
  });

  await check('Mobile normalization accepts valid Indian formats and rejects invalid input', () => {
    assert.equal(normalizeIndianMobileInput('9876543210'), '9876543210');
    assert.equal(normalizeIndianMobileInput('+91 98765-43210'), '9876543210');
    assert.equal(normalizeIndianMobileInput('919876543210'), '9876543210');
    assert.equal(normalizeIndianMobileInput('09876543210'), '9876543210');
    assert.equal(normalizeIndianMobileInput('1234567890'), null);
    assert.equal(normalizeIndianMobileInput('98765'), null);
    assert.equal(normalizeIndianMobileInput(''), null);
  });

  await check('Return URL order_id extraction rejects malformed identifiers', () => {
    assert.equal(
      extractVerifiedOrderIdFromSearch('?order_id=zoya_ord_1798710000000_abcdef1234&paid=true'),
      'zoya_ord_1798710000000_abcdef1234'
    );
    assert.equal(extractVerifiedOrderIdFromSearch('?order_id=../../evil'), null);
    assert.equal(extractVerifiedOrderIdFromSearch('?order_id=fake_order_1'), null);
    assert.equal(isSafePaymentOrderId('zoya_ord_123456'), true);
    assert.equal(isSafePaymentOrderId('not_a_zoya_order'), false);
  });

  await check('Order creation sends ONLY customerPhone (never amount/currency) and validates sandbox response', async () => {
    let sentUrl = '';
    let sentInit: RequestInit | undefined;
    const mockFetch: typeof fetch = async (input, init) => {
      sentUrl = String(input);
      sentInit = init;
      return new Response(JSON.stringify({ success: true, order: makeOrder() }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const result = await createCashfreeSandboxOrder('+91 98765 43210', mockFetch);
    assert.equal(result.ok, true);
    assert.equal(sentUrl, '/api/payments/cashfree/orders');
    assert.equal(sentInit?.method, 'POST');
    assert.equal(sentInit?.credentials, 'include');
    const body = JSON.parse(String(sentInit?.body || '{}')) as Record<string, unknown>;
    assert.deepEqual(Object.keys(body), ['customerPhone']);
    assert.equal(body.customerPhone, '9876543210');
  });

  await check('Order creation rejects unauthenticated 401, duplicate 409, upstream 503, and tampered/production payloads', async () => {
    const unauth = await createCashfreeSandboxOrder('9876543210', async () =>
      new Response(JSON.stringify({ success: false, code: 'AUTH_REQUIRED', error: 'Sign in required' }), {
        status: 401,
      })
    );
    assert.equal(unauth.ok, false);
    if (!unauth.ok) {
      assert.equal(unauth.status, 401);
      assert.equal(unauth.code, 'AUTH_REQUIRED');
    }

    const dup = await createCashfreeSandboxOrder('9876543210', async () =>
      new Response(
        JSON.stringify({ success: false, code: 'LICENSE_ALREADY_OWNED', error: 'Already owned' }),
        { status: 409 }
      )
    );
    assert.equal(dup.ok, false);
    if (!dup.ok) {
      assert.equal(dup.status, 409);
      assert.equal(dup.code, 'LICENSE_ALREADY_OWNED');
    }

    const fail = await createCashfreeSandboxOrder('9876543210', async () =>
      new Response(JSON.stringify({ success: false, code: 'CASHFREE_NOT_CONFIGURED' }), {
        status: 503,
      })
    );
    assert.equal(fail.ok, false);
    if (!fail.ok) assert.equal(fail.status, 503);

    const wrongEnv = await createCashfreeSandboxOrder('9876543210', async () =>
      new Response(
        JSON.stringify({
          success: true,
          order: makeOrder({ environment: 'production' as 'sandbox' }),
        }),
        { status: 201 }
      )
    );
    assert.equal(wrongEnv.ok, false);
    if (!wrongEnv.ok) assert.equal(wrongEnv.code, 'INVALID_ORDER_RESPONSE');

    const wrongAmt = await createCashfreeSandboxOrder('9876543210', async () =>
      new Response(JSON.stringify({ success: true, order: makeOrder({ amount: 1 }) }), {
        status: 201,
      })
    );
    assert.equal(wrongAmt.ok, false);
    if (!wrongAmt.ok) assert.equal(wrongAmt.code, 'INVALID_ORDER_RESPONSE');

    const missingSession = await createCashfreeSandboxOrder('9876543210', async () =>
      new Response(JSON.stringify({ success: true, order: makeOrder({ paymentSessionId: '' }) }), {
        status: 201,
      })
    );
    assert.equal(missingSession.ok, false);
    if (!missingSession.ok) assert.equal(missingSession.code, 'INVALID_ORDER_RESPONSE');
  });

  await check('Verification and status calls enforce sandbox payload validation and handle terminal states', async () => {
    const fulfilledOrder = makeOrder({
      status: 'FULFILLED',
      licenseId: 'lic_1',
      maskedKey: 'ZOYA-••••-••••-TEST',
      cfPaymentId: 'pay_1',
      fulfilledAt: '2026-12-31T12:05:00.000Z',
    });

    const verified = await verifyCashfreeOrderWithBackend(fulfilledOrder.orderId, async () =>
      new Response(JSON.stringify({ success: true, order: fulfilledOrder, verifiedWithCashfree: true }), {
        status: 200,
      })
    );
    assert.equal(verified.ok, true);
    if (verified.ok) {
      const ui = mapVerifiedOrderToUiState(verified.order);
      assert.equal(ui.kind, 'success');
      assert.equal(ui.terminal, true);
    }

    const statusCheck = await fetchCashfreeOrderStatus(fulfilledOrder.orderId, async () =>
      new Response(JSON.stringify({ success: true, order: makeOrder({ status: 'PENDING' }) }), {
        status: 200,
      })
    );
    assert.equal(statusCheck.ok, true);
    if (statusCheck.ok) {
      const cancelledUi = mapVerifiedOrderToUiState(statusCheck.order, {
        checkoutClosedWithError: true,
      });
      assert.equal(cancelledUi.kind, 'pending');
      assert.equal(cancelledUi.title, 'Payment Not Completed');
      assert.equal(cancelledUi.terminal, false);
    }

    assert.equal(mapVerifiedOrderToUiState(makeOrder({ status: 'FAILED' })).kind, 'error');
    assert.equal(mapVerifiedOrderToUiState(makeOrder({ status: 'EXPIRED' })).kind, 'error');
    assert.equal(mapVerifiedOrderToUiState(makeOrder({ status: 'AMOUNT_MISMATCH' })).kind, 'error');
    assert.equal(
      mapVerifiedOrderToUiState(makeOrder({ status: 'DUPLICATE_PAYMENT' })).kind,
      'already_owned'
    );
  });

  await check('License ownership detection recognizes active and unactivated Lifetime licenses, rejects revoked/none/401', async () => {
    const baseLicense = {
      id: 'lic_1',
      maskedKey: 'ZOYA-••••-••••-TEST',
      licenseType: 'Lifetime' as const,
      createdAt: '2026-12-01T00:00:00.000Z',
      activatedAt: null,
      lastSeenAt: null,
      revokedAt: null,
      canRevealKey: true,
      canUnbindDevice: false,
      lastUnboundAt: null,
      lastUserUnboundAt: null,
      nextUnbindAvailableAt: null,
      matchMethod: 'user_sub' as const,
      linkedDevice: null,
    };

    const activeSummary: UserLicenseSummary = {
      status: 'active',
      hasLicense: true,
      license: { ...baseLicense, status: 'active' },
      licenseCount: 1,
      linkageMode: 'user_sub_or_verified_email',
    };
    const unactivatedSummary: UserLicenseSummary = {
      status: 'unactivated',
      hasLicense: true,
      license: { ...baseLicense, status: 'unactivated' },
      licenseCount: 1,
      linkageMode: 'user_sub_or_verified_email',
    };
    const revokedSummary: UserLicenseSummary = {
      status: 'revoked',
      hasLicense: false,
      license: { ...baseLicense, status: 'revoked', canRevealKey: false },
      licenseCount: 1,
      linkageMode: 'user_sub_or_verified_email',
    };
    const forgedRevokedSummary: UserLicenseSummary = {
      status: 'revoked',
      hasLicense: true,
      license: { ...baseLicense, status: 'revoked', canRevealKey: false },
      licenseCount: 1,
      linkageMode: 'user_sub_or_verified_email',
    };
    const noneSummary: UserLicenseSummary = {
      status: 'not_purchased',
      hasLicense: false,
      license: null,
      licenseCount: 0,
      linkageMode: 'user_sub_or_verified_email',
    };

    assert.equal(hasValidLifetimeLicenseOwnership(activeSummary), true);
    assert.equal(hasValidLifetimeLicenseOwnership(unactivatedSummary), true);
    assert.equal(hasValidLifetimeLicenseOwnership(revokedSummary), false);
    assert.equal(hasValidLifetimeLicenseOwnership(forgedRevokedSummary), false);
    assert.equal(hasValidLifetimeLicenseOwnership(noneSummary), false);
    assert.equal(hasValidLifetimeLicenseOwnership(null), false);

    // fetchAccountLicenseOwnership uses GET /api/account/dashboard with credentials: 'include' and no-store
    let requestedUrl = '';
    let requestedInit: RequestInit | undefined;
    const ownedRes = await fetchAccountLicenseOwnership(async (input, init) => {
      requestedUrl = String(input);
      requestedInit = init;
      return new Response(
        JSON.stringify({ success: true, user: { id: 'u1' }, licenseSummary: activeSummary }),
        { status: 200 }
      );
    });
    assert.equal(requestedUrl, '/api/account/dashboard');
    assert.equal(requestedInit?.method, 'GET');
    assert.equal(requestedInit?.credentials, 'include');
    assert.equal(requestedInit?.cache, 'no-store');
    assert.equal(ownedRes.ok, true);
    if (ownedRes.ok) assert.equal(ownedRes.ownsValidLifetimeLicense, true);

    const unactRes = await fetchAccountLicenseOwnership(async () =>
      new Response(
        JSON.stringify({ success: true, user: { id: 'u1' }, licenseSummary: unactivatedSummary }),
        { status: 200 }
      )
    );
    assert.equal(unactRes.ok, true);
    if (unactRes.ok) assert.equal(unactRes.ownsValidLifetimeLicense, true);

    const revRes = await fetchAccountLicenseOwnership(async () =>
      new Response(
        JSON.stringify({ success: true, user: { id: 'u1' }, licenseSummary: revokedSummary }),
        { status: 200 }
      )
    );
    assert.equal(revRes.ok, true);
    if (revRes.ok) assert.equal(revRes.ownsValidLifetimeLicense, false);

    const noneRes = await fetchAccountLicenseOwnership(async () =>
      new Response(
        JSON.stringify({ success: true, user: { id: 'u1' }, licenseSummary: noneSummary }),
        { status: 200 }
      )
    );
    assert.equal(noneRes.ok, true);
    if (noneRes.ok) assert.equal(noneRes.ownsValidLifetimeLicense, false);

    const expiredRes = await fetchAccountLicenseOwnership(async () =>
      new Response(JSON.stringify({ success: false, error: 'Unauthorized' }), { status: 401 })
    );
    assert.equal(expiredRes.ok, false);
    if (!expiredRes.ok) {
      assert.equal(expiredRes.status, 401);
      assert.equal(expiredRes.code, 'AUTH_REQUIRED');
    }
  });

  console.log(`\nALL ${passed} CASHFREE FRONTEND CONTRACT TESTS PASSED.`);
}

runTests().catch((err) => {
  console.error('FRONTEND PAYMENT TEST FAILURE:', err);
  process.exit(1);
});
