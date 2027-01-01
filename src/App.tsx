/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useCallback } from 'react';
import { Loader2 } from 'lucide-react';
import { Navbar } from './components/Navbar';
import { Hero } from './components/Hero';
import { LifetimeLicenseCard, type ResumePurchaseSignal } from './components/LifetimeLicenseCard';
import { ApkDownload } from './components/ApkDownload';
import { FeatureGrid } from './components/FeatureGrid';
import { InstallationGuide } from './components/InstallationGuide';
import { Faq } from './components/Faq';
import { Footer } from './components/Footer';
import { LivingBackground } from './components/LivingBackground';
import { PrivacyPolicyPage } from './components/PrivacyPolicyPage';
import { TermsConditionsPage } from './components/legal/TermsConditionsPage';
import { RefundPolicyPage } from './components/legal/RefundPolicyPage';
import { DigitalDeliveryPage } from './components/legal/DigitalDeliveryPage';
import { AboutPage } from './components/legal/AboutPage';
import { ContactPage } from './components/legal/ContactPage';
import { TermsModal } from './components/TermsModal';
import { ContactModal } from './components/ContactModal';
import { LoginModal, mapAuthErrorCode } from './components/LoginModal';
import { AccountDashboard } from './components/AccountDashboard';
import { AdminPortalModal } from './components/admin/AdminPortalModal';
import { ReleaseMetadata } from '../server/storage';
import { DEFAULT_APK_CONFIG } from './config/apkConfig';
import { ZOYA_LEGAL_INFO, type SiteInfoRouteKey } from './config/legalConfig';
import type { AuthenticatedUser } from './types/account';

type AppView = 'home' | 'account' | SiteInfoRouteKey;

function isAccountPath(pathname: string): boolean {
  const clean = pathname.replace(/\/+$/, '') || '/';
  return clean === '/account' || clean === '/dashboard';
}

function resolveLegalRouteFromPath(pathname: string): SiteInfoRouteKey | null {
  const clean = pathname.replace(/\/+$/, '') || '/';
  if (clean === ZOYA_LEGAL_INFO.routes.about) return 'about';
  if (clean === ZOYA_LEGAL_INFO.routes.contact) return 'contact';
  if (clean === ZOYA_LEGAL_INFO.routes.privacy || clean === ZOYA_LEGAL_INFO.routes.privacyLegacy) {
    return 'privacy';
  }
  if (clean === ZOYA_LEGAL_INFO.routes.terms) return 'terms';
  if (clean === ZOYA_LEGAL_INFO.routes.refund) return 'refund';
  if (clean === ZOYA_LEGAL_INFO.routes.delivery) return 'delivery';
  return null;
}

const PENDING_PURCHASE_STORAGE_KEY = 'zoya_pending_lifetime_purchase';
const PENDING_PURCHASE_TTL_MS = 15 * 60 * 1000; // 15 minutes

interface PendingPurchaseIntent {
  intent: 'lifetime_license';
  createdAt: number;
  customerPhone?: string;
}

function savePendingPurchaseIntent(customerPhone?: string): void {
  if (typeof window === 'undefined') return;
  try {
    const payload: PendingPurchaseIntent = {
      intent: 'lifetime_license',
      createdAt: Date.now(),
      ...(customerPhone ? { customerPhone } : {}),
    };
    window.sessionStorage.setItem(PENDING_PURCHASE_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota/privacy restrictions
  }
}

function readPendingPurchaseIntent(): PendingPurchaseIntent | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(PENDING_PURCHASE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingPurchaseIntent> | null;
    if (
      !parsed ||
      parsed.intent !== 'lifetime_license' ||
      typeof parsed.createdAt !== 'number' ||
      !Number.isFinite(parsed.createdAt)
    ) {
      window.sessionStorage.removeItem(PENDING_PURCHASE_STORAGE_KEY);
      return null;
    }
    const ageMs = Date.now() - parsed.createdAt;
    if (ageMs < 0 || ageMs > PENDING_PURCHASE_TTL_MS) {
      window.sessionStorage.removeItem(PENDING_PURCHASE_STORAGE_KEY);
      return null;
    }
    return {
      intent: 'lifetime_license',
      createdAt: parsed.createdAt,
      ...(typeof parsed.customerPhone === 'string' && parsed.customerPhone.trim()
        ? { customerPhone: parsed.customerPhone.trim() }
        : {}),
    };
  } catch {
    return null;
  }
}

function clearPendingPurchaseIntent(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(PENDING_PURCHASE_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

export default function App() {
  const [latestRelease, setLatestRelease] = useState<ReleaseMetadata | null>(null);
  const [loadingRelease, setLoadingRelease] = useState(true);
  const [releaseError, setReleaseError] = useState<string | null>(null);
  const [termsOpen, setTermsOpen] = useState(false);
  const [contactOpen, setContactOpen] = useState(false);
  const [adminOpen, setAdminOpen] = useState(false);

  // Stage 1 & 2 User Authentication & Account Dashboard State (strictly server-verified, never localStorage)
  const [authUser, setAuthUser] = useState<AuthenticatedUser | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [loginOpen, setLoginOpen] = useState(false);
  const [loginMessage, setLoginMessage] = useState<string | null>(null);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loginReturnTo, setLoginReturnTo] = useState<string>('/account');
  const [resumePurchaseSignal, setResumePurchaseSignal] = useState<ResumePurchaseSignal | null>(
    null
  );
  const [activeView, setActiveView] = useState<AppView>(() => {
    if (typeof window === 'undefined') return 'home';
    const legalRoute = resolveLegalRouteFromPath(window.location.pathname);
    if (legalRoute) return legalRoute;
    if (isAccountPath(window.location.pathname)) {
      return readPendingPurchaseIntent() ? 'home' : 'account';
    }
    return 'home';
  });

  // Fetch real latest published release from backend with honest error state
  const fetchLatestRelease = useCallback(async () => {
    setLoadingRelease(true);
    setReleaseError(null);
    try {
      const res = await fetch('/api/releases/latest', {
        cache: 'no-store',
        headers: { Accept: 'application/json' },
      });
      const text = await res.text();
      if (!res.ok) {
        setLatestRelease(null);
        setReleaseError(`The release server returned an error (HTTP ${res.status}). Please try again.`);
        return;
      }

      let data: { published?: boolean; release?: ReleaseMetadata | null } | null = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        setLatestRelease(null);
        setReleaseError('Could not read release information from the server. Please try again.');
        return;
      }

      if (data && data.published && data.release) {
        setLatestRelease(data.release);
        setReleaseError(null);
      } else {
        setLatestRelease(null);
        setReleaseError(null);
      }
    } catch (err) {
      console.warn('Could not query releases backend:', err);
      setLatestRelease(null);
      setReleaseError('Could not reach the release server. Please check your connection and try again.');
    } finally {
      setLoadingRelease(false);
    }
  }, []);

  const verifySessionPromiseRef = React.useRef<Promise<AuthenticatedUser | null> | null>(null);

  // Verify user session strictly from server HttpOnly cookie (deduplicates concurrent in-flight checks)
  const verifyUserSession = useCallback(async (): Promise<AuthenticatedUser | null> => {
    if (verifySessionPromiseRef.current) {
      return verifySessionPromiseRef.current;
    }

    setAuthLoading(true);
    const requestPromise = (async (): Promise<AuthenticatedUser | null> => {
      try {
        const res = await fetch('/api/auth/session', {
          method: 'GET',
          credentials: 'include',
          cache: 'no-store',
          headers: { Accept: 'application/json' },
        });
        const data = (await res.json().catch(() => ({}))) as {
          authenticated?: boolean;
          user?: AuthenticatedUser | null;
        };

        if (res.ok && data.authenticated && data.user) {
          setAuthUser(data.user);
          return data.user;
        }

        setAuthUser(null);
        return null;
      } catch {
        setAuthUser(null);
        return null;
      } finally {
        verifySessionPromiseRef.current = null;
        setAuthLoading(false);
      }
    })();

    verifySessionPromiseRef.current = requestPromise;
    return requestPromise;
  }, []);

  const navigateToHome = useCallback((replaceHistory = false) => {
    setActiveView('home');
    if (typeof window !== 'undefined' && window.location.pathname !== '/') {
      if (replaceHistory) {
        window.history.replaceState({ view: 'home' }, '', '/');
      } else {
        window.history.pushState({ view: 'home' }, '', '/');
      }
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }, []);

  const navigateToAccount = useCallback((replaceHistory = false) => {
    setActiveView('account');
    setLoginOpen(false);
    setLoginMessage(null);
    setLoginError(null);
    if (typeof window !== 'undefined' && !isAccountPath(window.location.pathname)) {
      if (replaceHistory) {
        window.history.replaceState({ view: 'account' }, '', '/account');
      } else {
        window.history.pushState({ view: 'account' }, '', '/account');
      }
    }
    window.scrollTo({ top: 0, behavior: 'auto' });
  }, []);

  const navigateToLegal = useCallback((route: SiteInfoRouteKey, replaceHistory = false) => {
    setActiveView(route);
    setLoginOpen(false);
    if (typeof window !== 'undefined') {
      const currentClean = window.location.pathname.replace(/\/+$/, '') || '/';
      const targetPath = ZOYA_LEGAL_INFO.routes[route];
      // Preserve legacy /ploecy URL in place if user is already visiting it for Privacy Policy
      const alreadyOnTarget =
        currentClean === targetPath ||
        (route === 'privacy' && currentClean === ZOYA_LEGAL_INFO.routes.privacyLegacy);
      if (!alreadyOnTarget) {
        if (replaceHistory) {
          window.history.replaceState({ view: route }, '', targetPath);
        } else {
          window.history.pushState({ view: route }, '', targetPath);
        }
      }
    }
    window.scrollTo({ top: 0, behavior: 'auto' });
  }, []);

  const navigateToPrivacy = useCallback(
    (replaceHistory = false) => navigateToLegal('privacy', replaceHistory),
    [navigateToLegal]
  );

  // Initial load: fetch releases, verify server session, handle OAuth callback error params & route protection
  useEffect(() => {
    let isCancelled = false;
    fetchLatestRelease();

    const stripAuthQueryParams = () => {
      const currentParams = new URLSearchParams(window.location.search);
      let changed = false;
      if (currentParams.has('auth_error')) {
        currentParams.delete('auth_error');
        changed = true;
      }
      if (currentParams.has('resume_purchase')) {
        currentParams.delete('resume_purchase');
        changed = true;
      }
      if (!changed) return;
      const remainingQuery = currentParams.toString();
      const cleanUrl = `${window.location.pathname}${remainingQuery ? `?${remainingQuery}` : ''}${window.location.hash}`;
      window.history.replaceState({}, '', cleanUrl);
    };

    const params = new URLSearchParams(window.location.search);
    const authErrorParam = params.get('auth_error');
    const normalizedAuthError = authErrorParam ? authErrorParam.trim().toLowerCase() : null;
    const isInvalidStateError = normalizedAuthError === 'invalid_state';
    const hasResumePurchaseParam = params.get('resume_purchase') === '1';

    const pendingPurchaseAtLoad = readPendingPurchaseIntent();
    const shouldResumePurchaseAtLoad = Boolean(pendingPurchaseAtLoad || hasResumePurchaseParam);
    if (authErrorParam && !isInvalidStateError) {
      const mapped = mapAuthErrorCode(authErrorParam);
      setLoginReturnTo(shouldResumePurchaseAtLoad ? '/?resume_purchase=1#pricing' : '/account');
      setLoginMessage(
        shouldResumePurchaseAtLoad
          ? 'Sign in with Google to purchase your Zoya Lifetime License.'
          : null
      );
      setLoginError(mapped);
      setLoginOpen(true);
      stripAuthQueryParams();
      if (shouldResumePurchaseAtLoad) {
        setActiveView('home');
        window.history.replaceState({ view: 'home' }, '', '/#pricing');
      }
    }

    const requestedAccountRoute = isAccountPath(window.location.pathname);

    verifyUserSession().then((verifiedUser) => {
      if (isCancelled) return;

      const pendingPurchase = readPendingPurchaseIntent();
      const shouldResumePurchase = Boolean(pendingPurchase || hasResumePurchaseParam);

      if (isInvalidStateError) {
        stripAuthQueryParams();
        if (verifiedUser) {
          setAuthUser(verifiedUser);
          setLoginError(null);
          setLoginMessage(null);
          setLoginOpen(false);
          if (shouldResumePurchase) {
            clearPendingPurchaseIntent();
            setActiveView('home');
            window.history.replaceState({ view: 'home' }, '', '/#pricing');
            setResumePurchaseSignal({
              nonce: Date.now(),
              customerPhone: pendingPurchase?.customerPhone,
            });
            return;
          }
          navigateToAccount(true);
          return;
        }

        if (requestedAccountRoute || shouldResumePurchase) {
          setActiveView('home');
          window.history.replaceState({ view: 'home' }, '', shouldResumePurchase ? '/#pricing' : '/');
        }
        setLoginReturnTo(shouldResumePurchase ? '/?resume_purchase=1#pricing' : '/account');
        setLoginMessage(
          shouldResumePurchase ? 'Sign in with Google to purchase your Zoya Lifetime License.' : null
        );
        setLoginError(mapAuthErrorCode(authErrorParam));
        setLoginOpen(true);
        return;
      }

      if (hasResumePurchaseParam && !requestedAccountRoute) {
        stripAuthQueryParams();
        if (verifiedUser) {
          clearPendingPurchaseIntent();
          setActiveView('home');
          setLoginOpen(false);
          setLoginMessage(null);
          setLoginError(null);
          window.history.replaceState({ view: 'home' }, '', '/#pricing');
          setResumePurchaseSignal({
            nonce: Date.now(),
            customerPhone: pendingPurchase?.customerPhone,
          });
          return;
        }
        if (!authErrorParam) {
          setLoginReturnTo('/?resume_purchase=1#pricing');
          setLoginMessage('Sign in with Google to purchase your Zoya Lifetime License.');
          setLoginError(null);
          setLoginOpen(true);
        }
        return;
      }

      if (requestedAccountRoute) {
        if (verifiedUser) {
          if (shouldResumePurchase) {
            clearPendingPurchaseIntent();
            setActiveView('home');
            setLoginOpen(false);
            setLoginMessage(null);
            setLoginError(null);
            window.history.replaceState({ view: 'home' }, '', '/#pricing');
            setResumePurchaseSignal({
              nonce: Date.now(),
              customerPhone: pendingPurchase?.customerPhone,
            });
            return;
          }
          setActiveView('account');
        } else {
          // Direct unauthenticated access to /account redirects to homepage and opens Login Card
          setActiveView('home');
          window.history.replaceState({ view: 'home' }, '', shouldResumePurchase ? '/#pricing' : '/');
          setLoginReturnTo(shouldResumePurchase ? '/?resume_purchase=1#pricing' : '/account');
          setLoginMessage(
            shouldResumePurchase
              ? 'Sign in with Google to purchase your Zoya Lifetime License.'
              : 'Sign in with Google to access your account dashboard.'
          );
          if (!authErrorParam) {
            setLoginError(null);
          }
          setLoginOpen(true);
        }
      }
    });

    // Check if user navigated with #admin hash
    if (window.location.hash === '#admin') {
      setAdminOpen(true);
    }

    const handleHashChange = () => {
      if (window.location.hash === '#admin') {
        setAdminOpen(true);
      }
    };
    window.addEventListener('hashchange', handleHashChange);
    return () => {
      isCancelled = true;
      window.removeEventListener('hashchange', handleHashChange);
    };
  }, [fetchLatestRelease, verifyUserSession, navigateToAccount]);

  // Protect browser back/forward navigation so protected account view is never exposed after logout
  useEffect(() => {
    const handlePopState = async () => {
      const legalRoute = resolveLegalRouteFromPath(window.location.pathname);
      if (legalRoute) {
        setActiveView(legalRoute);
        window.scrollTo({ top: 0, behavior: 'auto' });
        return;
      }

      if (isAccountPath(window.location.pathname)) {
        const verified = await verifyUserSession();
        if (verified) {
          setActiveView('account');
        } else {
          setActiveView('home');
          window.history.replaceState({ view: 'home' }, '', '/');
          setLoginMessage('Sign in with Google to access your account dashboard.');
          setLoginError(null);
          setLoginOpen(true);
        }
      } else {
        setActiveView('home');
      }
    };

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [verifyUserSession]);

  // Re-verify session if browser restores page from bfcache after logout
  useEffect(() => {
    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted && isAccountPath(window.location.pathname)) {
        verifyUserSession().then((verified) => {
          if (!verified) {
            setActiveView('home');
            window.history.replaceState({ view: 'home' }, '', '/');
          }
        });
      }
    };

    window.addEventListener('pageshow', handlePageShow);
    return () => window.removeEventListener('pageshow', handlePageShow);
  }, [verifyUserSession]);

  const handleAuthSuccess = useCallback(async () => {
    const verified = await verifyUserSession();
    if (!verified) return;

    const pendingPurchase = readPendingPurchaseIntent();
    if (pendingPurchase) {
      clearPendingPurchaseIntent();
      setLoginOpen(false);
      setLoginMessage(null);
      setLoginError(null);
      setActiveView('home');
      if (typeof window !== 'undefined' && window.location.hash !== '#pricing') {
        window.history.replaceState({ view: 'home' }, '', '/#pricing');
      }
      setResumePurchaseSignal({
        nonce: Date.now(),
        customerPhone: pendingPurchase.customerPhone,
      });
      return;
    }

    navigateToAccount(false);
  }, [verifyUserSession, navigateToAccount]);

  const handleSignOut = useCallback(async () => {
    try {
      await fetch('/api/auth/logout', {
        method: 'POST',
        credentials: 'include',
        cache: 'no-store',
        headers: { Accept: 'application/json' },
      });
    } catch {
      // Clear local state even if network hiccups
    } finally {
      clearPendingPurchaseIntent();
      setResumePurchaseSignal(null);
      setAuthUser(null);
      setLoginMessage(null);
      setLoginError(null);
      navigateToHome(true);
    }
  }, [navigateToHome]);

  const handleSessionExpired = useCallback(() => {
    setAuthUser(null);
    setActiveView('home');
    window.history.replaceState({ view: 'home' }, '', '/');
    setLoginMessage(null);
    setLoginError('Your sign-in session has expired. Please sign in with Google again.');
    setLoginOpen(true);
  }, []);

  const scrollToDownload = () => {
    const el = document.querySelector('#download');
    if (el) {
      el.scrollIntoView({ behavior: 'smooth' });
    }
  };

  const scrollToFeatures = () => {
    const el = document.querySelector('#features');
    if (el) {
      el.scrollIntoView({ behavior: 'smooth' });
    }
  };

  return (
    <div className="min-h-screen w-full min-w-0 overflow-x-clip bg-pink-ambient text-zinc-900 flex flex-col font-sans selection:bg-pink-500/15 selection:text-pink-700 relative">
      {/* Lightweight Living Particle & Flowing-Light Background */}
      <LivingBackground />

      {activeView === 'about' ? (
        <AboutPage
          onBackHome={() => navigateToHome(false)}
          onOpenAdmin={() => setAdminOpen(true)}
          onNavigateLegal={(route) => navigateToLegal(route, false)}
          onOpenContact={() => setContactOpen(true)}
        />
      ) : activeView === 'contact' ? (
        <ContactPage
          onBackHome={() => navigateToHome(false)}
          onOpenAdmin={() => setAdminOpen(true)}
          onNavigateLegal={(route) => navigateToLegal(route, false)}
          onOpenContact={() => setContactOpen(true)}
        />
      ) : activeView === 'privacy' ? (
        <PrivacyPolicyPage
          onBackHome={() => navigateToHome(false)}
          onOpenAdmin={() => setAdminOpen(true)}
          onNavigateLegal={(route) => navigateToLegal(route, false)}
          onOpenContact={() => setContactOpen(true)}
        />
      ) : activeView === 'terms' ? (
        <TermsConditionsPage
          onBackHome={() => navigateToHome(false)}
          onOpenAdmin={() => setAdminOpen(true)}
          onNavigateLegal={(route) => navigateToLegal(route, false)}
          onOpenContact={() => setContactOpen(true)}
        />
      ) : activeView === 'refund' ? (
        <RefundPolicyPage
          onBackHome={() => navigateToHome(false)}
          onOpenAdmin={() => setAdminOpen(true)}
          onNavigateLegal={(route) => navigateToLegal(route, false)}
          onOpenContact={() => setContactOpen(true)}
        />
      ) : activeView === 'delivery' ? (
        <DigitalDeliveryPage
          onBackHome={() => navigateToHome(false)}
          onOpenAdmin={() => setAdminOpen(true)}
          onNavigateLegal={(route) => navigateToLegal(route, false)}
          onOpenContact={() => setContactOpen(true)}
        />
      ) : activeView === 'account' ? (
        authLoading && !authUser ? (
          <div className="relative z-10 flex-1 min-h-screen flex flex-col items-center justify-center p-6 text-center gap-3">
            <Loader2 className="w-8 h-8 text-pink-600 animate-spin" aria-hidden="true" />
            <p className="text-sm font-medium text-zinc-600">
              Verifying your Zoya Voice Assistant session...
            </p>
          </div>
        ) : authUser ? (
          <AccountDashboard
            user={authUser}
            onBackHome={() => navigateToHome(false)}
            onSignOut={handleSignOut}
            onSessionExpired={handleSessionExpired}
            onUserUpdated={setAuthUser}
          />
        ) : null
      ) : (
        <>
          {/* Top Navigation */}
          <Navbar
            onOpenAdmin={() => setAdminOpen(true)}
            onOpenLogin={() => {
              clearPendingPurchaseIntent();
              setResumePurchaseSignal(null);
              setLoginReturnTo('/account');
              setLoginMessage(null);
              setLoginError(null);
              setLoginOpen(true);
            }}
            onOpenAccount={() => navigateToAccount(false)}
            onOpenPrivacy={() => navigateToPrivacy(false)}
            onOpenAbout={() => navigateToLegal('about', false)}
            onOpenContactPage={() => navigateToLegal('contact', false)}
            onOpenContact={() => setContactOpen(true)}
            authUser={authUser}
            authLoading={authLoading}
          />

          {/* Main Content Sections */}
          <main className="relative z-10 flex-1 min-w-0">
            {/* Hero Section */}
            <Hero
              latestRelease={latestRelease}
              onExploreDownloads={scrollToDownload}
              onExploreFeatures={scrollToFeatures}
              onDownloadClick={scrollToDownload}
            />

            {/* Standalone Zoya Lifetime License Pricing Card (separate from Download section) */}
            <LifetimeLicenseCard
              onNavigateLegal={(route) => navigateToLegal(route, false)}
              authUser={authUser}
              authLoading={authLoading}
              onRequireLogin={(message, options) => {
                savePendingPurchaseIntent(options?.customerPhone);
                setLoginReturnTo('/?resume_purchase=1#pricing');
                setLoginError(null);
                setLoginMessage(
                  message || 'Sign in with Google to purchase your Zoya Lifetime License.'
                );
                setLoginOpen(true);
              }}
              onSessionExpired={handleSessionExpired}
              onOpenAccount={() => navigateToAccount(false)}
              resumePurchaseSignal={resumePurchaseSignal}
              onResumePurchaseHandled={() => setResumePurchaseSignal(null)}
            />

            {/* Section 1 — Simple Setup */}
            <InstallationGuide
              minAndroidVersion={latestRelease?.minAndroidVersion || DEFAULT_APK_CONFIG.minAndroidVersion}
            />

            {/* Official Android Release / APK Download Area (APK-only information) */}
            <ApkDownload
              latestRelease={latestRelease}
              loading={loadingRelease}
              error={releaseError}
              onRetry={fetchLatestRelease}
              onOpenAdmin={() => setAdminOpen(true)}
            />

            {/* 8 Feature Cards directly below Download section */}
            <FeatureGrid />

            {/* Frequently Asked Questions */}
            <Faq
              apkConfig={
                latestRelease?.minAndroidVersion
                  ? {
                      ...DEFAULT_APK_CONFIG,
                      minAndroidVersion: latestRelease.minAndroidVersion,
                      minSdkVersion: latestRelease.minSdkVersion ?? DEFAULT_APK_CONFIG.minSdkVersion,
                    }
                  : DEFAULT_APK_CONFIG
              }
            />
          </main>

          {/* Footer with Creator Credit and Admin Link */}
          <div className="relative z-10">
            <Footer
              latestRelease={latestRelease}
              onOpenPrivacy={() => navigateToPrivacy(false)}
              onNavigateLegal={(route) => navigateToLegal(route, false)}
              onOpenContact={() => setContactOpen(true)}
              onOpenAdmin={() => setAdminOpen(true)}
            />
          </div>
        </>
      )}

      {/* Stage 1 Dark Premium Glassmorphism Login Card */}
      <LoginModal
        isOpen={loginOpen}
        onClose={() => {
          clearPendingPurchaseIntent();
          setResumePurchaseSignal(null);
          setLoginOpen(false);
          setLoginMessage(null);
          setLoginError(null);
        }}
        onAuthSuccess={handleAuthSuccess}
        onOpenPrivacy={() => {
          setLoginOpen(false);
          navigateToPrivacy(false);
        }}
        onOpenTerms={() => setTermsOpen(true)}
        initialMessage={loginMessage}
        initialError={loginError}
        returnTo={loginReturnTo}
      />

      {/* Modals for Terms of Service & Direct Creator Contact */}
      <TermsModal
        isOpen={termsOpen}
        onClose={() => setTermsOpen(false)}
        onOpenFullTerms={() => {
          setLoginOpen(false);
          navigateToLegal('terms', false);
        }}
      />
      <ContactModal isOpen={contactOpen} onClose={() => setContactOpen(false)} />

      {/* Secure Admin APK Release Management Portal */}
      <AdminPortalModal
        isOpen={adminOpen}
        onClose={() => {
          setAdminOpen(false);
          if (window.location.hash === '#admin') {
            history.pushState('', document.title, window.location.pathname + window.location.search);
          }
        }}
        onReleaseChanged={() => {
          fetchLatestRelease();
        }}
      />
    </div>
  );
}
