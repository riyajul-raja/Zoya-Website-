import React, { useEffect, useRef, useState } from 'react';
import {
  motion,
  useReducedMotion,
  useScroll,
  useTransform,
} from 'motion/react';
import { Loader2 } from 'lucide-react';
import { MagneticWrapper } from './LivingBackground';
import type { SiteInfoRouteKey } from '../config/legalConfig';
import type { AuthenticatedUser } from '../types/account';
import {
  createCashfreeOrder,
  fetchAccountLicenseOwnership,
  launchCashfreeCheckout,
  mapVerifiedOrderToUiState,
  normalizeIndianMobileInput,
  verifyCashfreeOrderWithBackend,
  type MappedPaymentUiState,
} from '../utils/cashfreeCheckout';

export interface ResumePurchaseSignal {
  nonce: number;
  customerPhone?: string;
}

interface LifetimeLicenseCardProps {
  onNavigateLegal?: (route: SiteInfoRouteKey) => void;
  authUser?: AuthenticatedUser | null;
  authLoading?: boolean;
  onRequireLogin?: (message?: string, options?: { customerPhone?: string }) => void;
  onSessionExpired?: () => void;
  onOpenAccount?: () => void;
  resumePurchaseSignal?: ResumePurchaseSignal | null;
  onResumePurchaseHandled?: () => void;
}

type CheckoutPhase =
  | 'idle'
  | 'creating_order'
  | 'checkout_open'
  | 'verifying';

const CUBIC_EASE = [0.16, 1, 0.3, 1] as const;

export const LifetimeLicenseCard: React.FC<LifetimeLicenseCardProps> = ({
  authUser = null,
  authLoading = false,
  onRequireLogin,
  onSessionExpired,
  onOpenAccount,
  resumePurchaseSignal = null,
  onResumePurchaseHandled,
}) => {
  const sectionRef = useRef<HTMLElement>(null);
  const phoneInputRef = useRef<HTMLInputElement>(null);
  const inFlightRef = useRef(false);
  const lastHandledResumeNonceRef = useRef<number | null>(null);
  const shouldReduceMotion = useReducedMotion();

  const [showPhoneInput, setShowPhoneInput] = useState(false);
  const [customerPhone, setCustomerPhone] = useState('');
  const [phoneError, setPhoneError] = useState<string | null>(null);
  const [phase, setPhase] = useState<CheckoutPhase>('idle');
  const [activeOrderId, setActiveOrderId] = useState<string | null>(null);
  const [paymentState, setPaymentState] = useState<MappedPaymentUiState | null>(null);
  const [ownershipState, setOwnershipState] = useState<'none' | 'checking' | 'owned'>('none');
  const [ownershipCheckedForUserId, setOwnershipCheckedForUserId] = useState<string | null>(null);
  const [resumedNotice, setResumedNotice] = useState(false);

  const { scrollYProgress } = useScroll({
    target: sectionRef,
    offset: ['start end', 'end start'],
  });
  const storyY = useTransform(scrollYProgress, [0, 0.5, 1], [18, 0, -18]);
  const storyScale = useTransform(scrollYProgress, [0, 0.2, 0.82, 1], [0.985, 1, 1, 0.985]);
  const storyOpacity = useTransform(scrollYProgress, [0, 0.14, 0.86, 1], [0.82, 1, 1, 0.84]);

  useEffect(() => {
    if (showPhoneInput && phoneInputRef.current) {
      phoneInputRef.current.focus();
    }
  }, [showPhoneInput]);

  useEffect(() => {
    if (!authUser) {
      setShowPhoneInput(false);
      setCustomerPhone('');
      setPhoneError(null);
      setActiveOrderId(null);
      setPaymentState(null);
      setPhase('idle');
      setOwnershipState('none');
      setOwnershipCheckedForUserId(null);
      setResumedNotice(false);
      return;
    }

    let cancelled = false;
    setOwnershipState('checking');
    setOwnershipCheckedForUserId(null);
    setShowPhoneInput(false);
    setPhoneError(null);

    fetchAccountLicenseOwnership().then((result) => {
      if (cancelled) return;
      if (!result.ok) {
        if (result.status === 401) {
          setOwnershipState('none');
          setOwnershipCheckedForUserId(null);
          onSessionExpired?.();
          return;
        }
        // Fail open to 'none' in UI only; backend strictly enforces duplicate-purchase prevention on order creation.
        setOwnershipState('none');
        setOwnershipCheckedForUserId(authUser.id);
        return;
      }

      if (result.ownsValidLifetimeLicense) {
        setOwnershipState('owned');
        setShowPhoneInput(false);
        setCustomerPhone('');
        setPhoneError(null);
        setActiveOrderId(null);
        setPaymentState(null);
        setResumedNotice(false);
      } else {
        setOwnershipState('none');
      }
      setOwnershipCheckedForUserId(authUser.id);
    });

    return () => {
      cancelled = true;
    };
  }, [authUser?.id, onSessionExpired]);

  const verifyOrderStatus = async (
    orderId: string,
    options?: { checkoutClosedWithError?: boolean }
  ) => {
    setPhase('verifying');
    try {
      const result = await verifyCashfreeOrderWithBackend(orderId);
      if (!result.ok) {
        if (result.status === 401) {
          setPaymentState(null);
          onSessionExpired?.();
          return;
        }
        if (
          result.code === 'DUPLICATE_PAYMENT' ||
          result.code === 'LICENSE_ALREADY_PURCHASED'
        ) {
          setOwnershipState('owned');
          setShowPhoneInput(false);
          setCustomerPhone('');
          setPhoneError(null);
          setPaymentState(null);
          setActiveOrderId(null);
          return;
        }
        if (result.order) {
          const mapped = mapVerifiedOrderToUiState(result.order, options);
          if (mapped.kind === 'success' || mapped.kind === 'already_owned') {
            setOwnershipState('owned');
            setShowPhoneInput(false);
            setCustomerPhone('');
            setPaymentState(null);
            setActiveOrderId(null);
            return;
          }
          setPaymentState(mapped);
          if (result.order.status !== 'PENDING') {
            setActiveOrderId(null);
          }
          return;
        }
        setPaymentState({
          kind: 'pending',
          title: 'Verification Pending',
          message: result.error,
          terminal: false,
        });
        return;
      }

      const mapped = mapVerifiedOrderToUiState(result.order, options);
      if (mapped.kind === 'success' || mapped.kind === 'already_owned') {
        setOwnershipState('owned');
        setShowPhoneInput(false);
        setCustomerPhone('');
        setPhoneError(null);
        setPaymentState(null);
        setActiveOrderId(null);
        return;
      }
      setPaymentState(mapped);
      if (mapped.terminal) {
        setActiveOrderId(null);
        setShowPhoneInput(false);
      }
    } finally {
      setPhase('idle');
    }
  };

  const handleCheckStatusClick = async () => {
    if (!activeOrderId || inFlightRef.current || phase !== 'idle') return;
    inFlightRef.current = true;
    try {
      await verifyOrderStatus(activeOrderId);
    } finally {
      inFlightRef.current = false;
    }
  };

  const startCheckoutWithPhone = async (normalizedPhone: string) => {
    if (inFlightRef.current) return;

    inFlightRef.current = true;
    setPhoneError(null);
    setPaymentState(null);
    setResumedNotice(false);
    setPhase('creating_order');

    try {
      const orderResult = await createCashfreeOrder(normalizedPhone);
      if (!orderResult.ok) {
        if (orderResult.status === 401) {
          onSessionExpired?.();
          return;
        }
        if (orderResult.status === 409) {
          setOwnershipState('owned');
          setShowPhoneInput(false);
          setCustomerPhone('');
          setPhoneError(null);
          setPaymentState(null);
          setActiveOrderId(null);
          return;
        }
        if (orderResult.code === 'INVALID_CUSTOMER_PHONE') {
          setShowPhoneInput(true);
          setPhoneError(orderResult.error);
          phoneInputRef.current?.focus();
          return;
        }
        setPaymentState({
          kind: 'error',
          title: 'Checkout Unavailable',
          message: orderResult.error,
          terminal: true,
        });
        return;
      }

      const { orderId, paymentSessionId, environment } = orderResult.order;
      setActiveOrderId(orderId);
      setPhase('checkout_open');

      let checkoutResult;
      try {
        checkoutResult = await launchCashfreeCheckout(paymentSessionId || '', environment);
      } catch {
        setActiveOrderId(null);
        setPaymentState({
          kind: 'error',
          title: 'Unable to Load Checkout',
          message: 'Cashfree checkout could not be opened. Please retry in a moment.',
          terminal: true,
        });
        return;
      }

      if (checkoutResult?.redirect) {
        setPaymentState({
          kind: 'pending',
          title: 'Redirecting to Checkout',
          message: 'Completing payment via Cashfree. Your payment will be verified automatically on return.',
          terminal: false,
        });
        return;
      }

      // Never trust browser checkout callbacks as payment proof — always verify server-side.
      await verifyOrderStatus(orderId, {
        checkoutClosedWithError: Boolean(checkoutResult?.error),
      });
    } finally {
      inFlightRef.current = false;
      setPhase('idle');
    }
  };

  useEffect(() => {
    if (!resumePurchaseSignal) return;
    if (!authUser || authLoading) return;
    if (ownershipCheckedForUserId !== authUser.id) return;
    if (lastHandledResumeNonceRef.current === resumePurchaseSignal.nonce) return;

    lastHandledResumeNonceRef.current = resumePurchaseSignal.nonce;
    onResumePurchaseHandled?.();

    sectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });

    if (ownershipState === 'owned') {
      return;
    }

    const normalizedSavedPhone = resumePurchaseSignal.customerPhone
      ? normalizeIndianMobileInput(resumePurchaseSignal.customerPhone)
      : null;

    if (normalizedSavedPhone) {
      setCustomerPhone(normalizedSavedPhone);
      setShowPhoneInput(false);
      void startCheckoutWithPhone(normalizedSavedPhone);
      return;
    }

    setShowPhoneInput(true);
    setPhoneError(null);
    setPaymentState(null);
    setResumedNotice(true);
  }, [
    resumePurchaseSignal,
    authUser,
    authLoading,
    ownershipCheckedForUserId,
    ownershipState,
    onResumePurchaseHandled,
  ]);

  const handlePaymentClick = async () => {
    if (inFlightRef.current || phase !== 'idle' || authLoading || ownershipState === 'checking') {
      return;
    }

    if (!authUser) {
      const normalizedDraftPhone = normalizeIndianMobileInput(customerPhone);
      onRequireLogin?.(
        'Sign in with Google to purchase your Zoya Lifetime License.',
        normalizedDraftPhone ? { customerPhone: normalizedDraftPhone } : undefined
      );
      return;
    }

    if (ownershipState === 'owned') {
      onOpenAccount?.();
      return;
    }

    if (paymentState?.kind === 'success' || paymentState?.kind === 'already_owned') {
      onOpenAccount?.();
      return;
    }

    if (!showPhoneInput) {
      setShowPhoneInput(true);
      setPhoneError(null);
      setPaymentState(null);
      return;
    }

    const normalizedPhone = normalizeIndianMobileInput(customerPhone);
    if (!normalizedPhone) {
      setPhoneError('Enter a valid 10-digit Indian mobile number.');
      phoneInputRef.current?.focus();
      return;
    }

    await startCheckoutWithPhone(normalizedPhone);
  };

  const isBusy = phase !== 'idle';
  const isCheckingOwnership = Boolean(authUser) && ownershipState === 'checking';
  const ownsValidLicense = Boolean(authUser) && ownershipState === 'owned';
  const ctaLabel =
    isCheckingOwnership
      ? 'Checking License Status...'
      : phase === 'creating_order'
        ? 'Starting Checkout...'
        : phase === 'checkout_open'
          ? 'Checkout Open...'
          : phase === 'verifying'
            ? 'Verifying Payment...'
            : '🔒 Secure Payment · ₹299';

  return (
    <section
      ref={sectionRef}
      id="pricing"
      aria-label="zoya & Lifetime License"
      className="relative section-py scroll-mt-20 overflow-hidden"
    >
      {/* Matching Homepage Ambient Halo & Transition Bridge */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 -z-10 section-ambient-halo"
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 bottom-0 h-20 -z-10 section-transition-bridge"
      />

      <motion.div
        className="max-w-2xl mx-auto px-3.5 sm:px-6"
        style={
          shouldReduceMotion
            ? undefined
            : { y: storyY, scale: storyScale, opacity: storyOpacity }
        }
      >
        {/* Single Continuous Pink + Deep Plum Liquid Glass Card */}
        <motion.div
          className="relative rounded-[26px] sm:rounded-[30px] p-[1px] bg-gradient-to-br from-pink-300/80 via-fuchsia-400/35 to-[#4a1942]/45 shadow-[0_24px_56px_-18px_rgba(74,25,66,0.28),0_12px_28px_-12px_rgba(219,39,119,0.2)]"
          initial={shouldReduceMotion ? false : { opacity: 0, y: 18 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: false, amount: 0.2 }}
          transition={{ duration: shouldReduceMotion ? 0 : 0.5, ease: CUBIC_EASE }}
        >
          <div className="relative overflow-hidden rounded-[25px] sm:rounded-[29px] bg-[linear-gradient(148deg,rgba(255,255,255,0.93)_0%,rgba(253,242,248,0.92)_46%,rgba(190,24,93,0.1)_78%,rgba(74,25,66,0.18)_100%)] backdrop-blur-2xl px-5 py-6 sm:px-8 sm:py-7 text-left shadow-[inset_0_1px_0_rgba(255,255,255,0.95),inset_0_-1px_0_rgba(74,25,66,0.1)]">
            {/* Subtle Liquid Glass Specular Highlights & Deep Plum Bloom */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-8 top-0 h-px bg-gradient-to-r from-transparent via-white to-transparent"
            />
            <div
              aria-hidden="true"
              className="pointer-events-none absolute -top-20 -right-16 w-56 h-56 rounded-full bg-pink-400/20 blur-3xl"
            />
            <div
              aria-hidden="true"
              className="pointer-events-none absolute -bottom-24 -left-12 w-60 h-60 rounded-full bg-[#4a1942]/18 blur-3xl"
            />

            <div className="relative z-10 flex flex-col items-start text-left">
              {/* 1. Prominent Price at Upper-Left */}
              <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5 tabular-nums">
                <span className="text-4xl sm:text-[48px] font-extrabold tracking-tight leading-none bg-gradient-to-r from-[#2d1238] via-[#4a1942] to-pink-600 bg-clip-text text-transparent">
                  ₹299
                </span>
                <span className="text-sm sm:text-[15px] font-medium text-[#4a1942]/80">
                  One-time payment
                </span>
              </div>

              {/* 2. Heading directly below price */}
              <h2 className="mt-2.5 text-xl sm:text-2xl font-bold tracking-tight leading-snug text-zinc-900 sm:whitespace-nowrap">
                <span className="text-pink-600">zoya</span> &amp; Lifetime License
              </h2>

              {/* Delicate Glass Divider */}
              <div
                aria-hidden="true"
                className="my-4 sm:my-5 w-full h-px bg-gradient-to-r from-[#4a1942]/20 via-pink-300/45 to-transparent"
              />

              {/* 3. Free Trial Line */}
              <p className="inline-flex items-center px-3 py-1.5 rounded-xl bg-pink-100/75 border border-pink-200/80 text-xs sm:text-sm font-semibold text-[#4a1942] shadow-[inset_0_1px_0_rgba(255,255,255,0.85)]">
                🎁 Free 10-minute use
              </p>

              {/* 4. Short Description */}
              <p className="mt-3 text-[13px] sm:text-sm lg:text-[15px] text-zinc-700 leading-relaxed max-w-xl">
                Ek baar license key purchase karna hai, uske baad roz jitna chahein utna use karein. No monthly subscription.
              </p>

              {/* 5. Phone Information (integrated, no nested heavy box) */}
              <div className="mt-4 sm:mt-5 w-full border-l-2 border-pink-500/70 pl-3.5 py-0.5 text-left">
                <p className="text-xs sm:text-sm font-bold text-zinc-900 leading-snug">
                  1 License = 1 Phone
                </p>
                <p className="mt-0.5 text-xs sm:text-[13px] text-zinc-600 leading-relaxed">
                  Switching phones? Log the old one out from your dashboard.
                </p>
              </div>

              {ownsValidLicense ? (
                /* Verified Lifetime License Owned State — Purchase CTA & mobile input strictly hidden */
                <div
                  role="status"
                  className="mt-6 w-full space-y-4"
                >
                  <div className="w-full rounded-2xl bg-[linear-gradient(135deg,rgba(236,253,245,0.92)_0%,rgba(253,242,248,0.88)_100%)] border border-emerald-300/75 px-4 py-3.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.9)]">
                    <p className="text-sm sm:text-[15px] font-bold text-[#2d1238] leading-snug">
                      ✓ Aapne Zoya Lifetime License pehle hi purchase kar liya hai.
                    </p>
                    <p className="mt-1.5 text-xs sm:text-[13px] text-[#4a1942]/85 leading-relaxed">
                      Ab dobara payment karne ki zaroorat nahi hai. Apna license Account Dashboard mein dekhein.
                    </p>
                  </div>

                  {onOpenAccount && (
                    <MagneticWrapper className="w-full min-w-0">
                      <button
                        type="button"
                        onClick={onOpenAccount}
                        className="group relative w-full min-h-[50px] sm:min-h-[54px] px-5 py-3 sm:py-3.5 rounded-2xl overflow-hidden font-semibold text-fluid-cta tracking-tight text-white bg-gradient-to-r from-[#4a1942] via-pink-600 to-rose-500 hover:from-[#3d1437] hover:via-pink-500 hover:to-rose-400 border border-pink-300/40 shadow-[0_12px_30px_-8px_rgba(219,39,119,0.48),inset_0_1px_0_rgba(255,255,255,0.28)] hover:shadow-[0_16px_36px_-8px_rgba(236,72,153,0.58),inset_0_1px_0_rgba(255,255,255,0.38)] hover:-translate-y-0.5 active:translate-y-0 active:scale-[0.99] transition-all duration-200 flex items-center justify-center cursor-pointer text-center focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-pink-600"
                      >
                        <span
                          aria-hidden="true"
                          className="pointer-events-none absolute inset-x-0 top-0 h-1/2 bg-gradient-to-b from-white/20 to-transparent"
                        />
                        <span className="relative z-10">Open Account Dashboard →</span>
                      </button>
                    </MagneticWrapper>
                  )}
                </div>
              ) : (
                <>
                  {/* Progressive inline mobile input (only shown after signed-in click when missing) */}
                  {showPhoneInput && authUser && (
                    <div className="mt-4 w-full">
                      <label
                        htmlFor="cashfree-customer-phone"
                        className="block text-xs font-semibold text-[#4a1942] mb-1.5"
                      >
                        Mobile number (required for secure checkout)
                      </label>
                      {resumedNotice && (
                        <p className="mb-1.5 text-xs text-[#4a1942]/80">
                          Signed in. Enter your 10-digit mobile number to open ₹299 checkout.
                        </p>
                      )}
                      <input
                        ref={phoneInputRef}
                        id="cashfree-customer-phone"
                        type="tel"
                        inputMode="tel"
                        autoComplete="tel-national"
                        maxLength={15}
                        value={customerPhone}
                        onChange={(e) => {
                          setCustomerPhone(e.target.value);
                          if (phoneError) setPhoneError(null);
                          if (resumedNotice) setResumedNotice(false);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            void handlePaymentClick();
                          }
                        }}
                        disabled={isBusy}
                        placeholder="10-digit Indian mobile number"
                        className="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-white/85 border border-pink-300/70 text-base sm:text-sm text-zinc-900 placeholder:text-zinc-400 focus:outline-none focus:ring-2 focus:ring-pink-500/40 focus:border-pink-500 disabled:opacity-60 tabular-nums"
                      />
                      {phoneError && (
                        <p role="alert" className="mt-1.5 text-xs font-medium text-rose-700">
                          {phoneError}
                        </p>
                      )}
                    </div>
                  )}

                  {/* Compact inline payment verification / result feedback */}
                  {paymentState && (
                    <div
                      role={paymentState.kind === 'error' ? 'alert' : 'status'}
                      className={`mt-4 w-full rounded-xl px-3.5 py-2.5 text-xs sm:text-[13px] leading-relaxed border ${
                        paymentState.kind === 'success' || paymentState.kind === 'already_owned'
                          ? 'bg-emerald-50/90 border-emerald-200 text-emerald-900'
                          : paymentState.kind === 'pending'
                            ? 'bg-amber-50/90 border-amber-200 text-amber-900'
                            : 'bg-rose-50/90 border-rose-200 text-rose-900'
                      }`}
                    >
                      <p className="font-semibold">{paymentState.title}</p>
                      <p className="mt-0.5">{paymentState.message}</p>
                      <div className="mt-2 flex flex-wrap items-center gap-3">
                        {paymentState.kind === 'pending' && activeOrderId && (
                          <button
                            type="button"
                            onClick={() => void handleCheckStatusClick()}
                            disabled={isBusy}
                            className="font-semibold text-[#4a1942] underline underline-offset-2 hover:text-pink-700 cursor-pointer disabled:opacity-50"
                          >
                            Check Status
                          </button>
                        )}
                        {(paymentState.kind === 'success' || paymentState.kind === 'already_owned') &&
                          onOpenAccount && (
                            <button
                              type="button"
                              onClick={onOpenAccount}
                              className="font-semibold text-emerald-800 underline underline-offset-2 hover:text-emerald-950 cursor-pointer"
                            >
                              Open Account Dashboard →
                            </button>
                          )}
                      </div>
                    </div>
                  )}

                  {/* 6. Bottom Pink Gradient Payment CTA */}
                  <div className="mt-6 w-full">
                    <MagneticWrapper className="w-full min-w-0">
                      <button
                        type="button"
                        onClick={() => void handlePaymentClick()}
                        disabled={isBusy || authLoading || isCheckingOwnership}
                        aria-busy={isBusy || isCheckingOwnership}
                        className="group relative w-full min-h-[50px] sm:min-h-[54px] px-5 py-3 sm:py-3.5 rounded-2xl overflow-hidden font-semibold text-fluid-cta tracking-tight text-white bg-gradient-to-r from-[#4a1942] via-pink-600 to-rose-500 hover:from-[#3d1437] hover:via-pink-500 hover:to-rose-400 border border-pink-300/40 shadow-[0_12px_30px_-8px_rgba(219,39,119,0.48),inset_0_1px_0_rgba(255,255,255,0.28)] hover:shadow-[0_16px_36px_-8px_rgba(236,72,153,0.58),inset_0_1px_0_rgba(255,255,255,0.38)] hover:-translate-y-0.5 active:translate-y-0 active:scale-[0.99] transition-all duration-200 flex items-center justify-center gap-2 cursor-pointer text-center focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-pink-600 tabular-nums disabled:opacity-70 disabled:cursor-wait disabled:hover:translate-y-0"
                      >
                        <span
                          aria-hidden="true"
                          className="pointer-events-none absolute inset-x-0 top-0 h-1/2 bg-gradient-to-b from-white/20 to-transparent"
                        />
                        {(isBusy || isCheckingOwnership) && (
                          <Loader2 className="relative z-10 w-4 h-4 animate-spin shrink-0" aria-hidden="true" />
                        )}
                        <span className="relative z-10">{ctaLabel}</span>
                      </button>
                    </MagneticWrapper>
                  </div>
                </>
              )}
            </div>
          </div>
        </motion.div>
      </motion.div>
    </section>
  );
};
