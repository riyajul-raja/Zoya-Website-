import React, { useState, useEffect, useCallback, useRef } from 'react';
import { motion, useReducedMotion } from 'motion/react';
import {
  ArrowLeft,
  LogOut,
  ShieldCheck,
  KeyRound,
  Smartphone,
  CheckCircle2,
  Clock,
  AlertCircle,
  Eye,
  EyeOff,
  Copy,
  Check,
  RefreshCw,
  User as UserIcon,
  Mail,
  Fingerprint,
  Loader2,
  XCircle,
  Unlink,
  X,
} from 'lucide-react';
import { ZoyaLogo } from './ZoyaLogo';
import type {
  AuthenticatedUser,
  UserLicenseSummary,
  AccountDashboardPayload,
} from '../types/account';
import {
  extractVerifiedOrderIdFromSearch,
  mapVerifiedOrderToUiState,
  verifyCashfreeOrderWithBackend,
  type MappedPaymentUiState,
} from '../utils/cashfreeCheckout';

interface AccountDashboardProps {
  user: AuthenticatedUser;
  onBackHome: () => void;
  onSignOut: () => Promise<void>;
  onSessionExpired: () => void;
  onUserUpdated: (user: AuthenticatedUser) => void;
}

export const USER_UNLINK_COOLDOWN_MS = 24 * 60 * 60 * 1000; // 24 hours

export interface UnlinkCooldownUiState {
  hasUserUnbindHistory: boolean;
  active: boolean;
  expired: boolean;
  lastUserUnboundAt: string | null;
  nextUnbindAvailableAt: string | null;
  remainingMs: number;
  remainingSeconds: number;
  formattedCountdown: string;
  formattedUnlockTime: string | null;
  unlockTimeLabel: string | null;
  statusText: string | null;
}

export function formatCooldownDurationHhMmSs(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds)) return '00:00:00';
  const clamped = Math.min(24 * 60 * 60, Math.max(0, Math.floor(totalSeconds)));
  const hours = Math.floor(clamped / 3600);
  const minutes = Math.floor((clamped % 3600) / 60);
  const seconds = clamped % 60;
  return [hours, minutes, seconds].map((unit) => String(unit).padStart(2, '0')).join(':');
}

/**
 * Formats the next eligible unlink timestamp (lastUserUnboundAt + 24 hours) using the
 * browser/device local timezone and 12-hour clock (e.g., "Tomorrow, 10:00 AM" or "Today, 10:00 AM").
 * Never hardcodes India timezone or any specific timezone.
 */
export function formatLocalUnlockTime12Hour(
  unlockAtMs: number,
  nowMs: number = Date.now()
): string {
  if (!Number.isFinite(unlockAtMs)) return '';
  const unlockDate = new Date(unlockAtMs);
  const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const nowDate = new Date(safeNowMs);

  const hours24 = unlockDate.getHours();
  const minutes = unlockDate.getMinutes();
  const period = hours24 >= 12 ? 'PM' : 'AM';
  const hours12 = hours24 % 12 === 0 ? 12 : hours24 % 12;
  const time12h = `${hours12}:${String(minutes).padStart(2, '0')} ${period}`;

  const todayStart = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate());
  const unlockDayStart = new Date(
    unlockDate.getFullYear(),
    unlockDate.getMonth(),
    unlockDate.getDate()
  );
  const dayDiff = Math.round(
    (unlockDayStart.getTime() - todayStart.getTime()) / (24 * 60 * 60 * 1000)
  );

  if (dayDiff === 1) {
    return `Tomorrow, ${time12h}`;
  }
  if (dayDiff === 0) {
    return `Today, ${time12h}`;
  }

  const monthDay = new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
  }).format(unlockDate);
  return `${monthDay}, ${time12h}`;
}

/**
 * Resolves the authoritative user self-unbind ISO timestamp from the server license view.
 * Prioritizes `lastUserUnboundAt` and falls back to `nextUnbindAvailableAt - 24 hours` if needed.
 */
export function resolveAuthoritativeUserUnboundAt(
  license:
    | {
        lastUserUnboundAt?: string | null;
        nextUnbindAvailableAt?: string | null;
      }
    | null
    | undefined
): string | null {
  if (!license) return null;
  if (
    typeof license.lastUserUnboundAt === 'string' &&
    license.lastUserUnboundAt.trim() &&
    Number.isFinite(Date.parse(license.lastUserUnboundAt.trim()))
  ) {
    return license.lastUserUnboundAt.trim();
  }
  if (
    typeof license.nextUnbindAvailableAt === 'string' &&
    license.nextUnbindAvailableAt.trim() &&
    Number.isFinite(Date.parse(license.nextUnbindAvailableAt.trim()))
  ) {
    return new Date(
      Date.parse(license.nextUnbindAvailableAt.trim()) - USER_UNLINK_COOLDOWN_MS
    ).toISOString();
  }
  return null;
}

export function computeUnlinkCooldownUiState(
  lastUserUnboundAt: string | null | undefined,
  nowMs: number = Date.now()
): UnlinkCooldownUiState {
  if (!lastUserUnboundAt || typeof lastUserUnboundAt !== 'string') {
    return {
      hasUserUnbindHistory: false,
      active: false,
      expired: false,
      lastUserUnboundAt: null,
      nextUnbindAvailableAt: null,
      remainingMs: 0,
      remainingSeconds: 0,
      formattedCountdown: '00:00:00',
      formattedUnlockTime: null,
      unlockTimeLabel: null,
      statusText: null,
    };
  }

  const unboundAtMs = Date.parse(lastUserUnboundAt);
  if (!Number.isFinite(unboundAtMs)) {
    return {
      hasUserUnbindHistory: false,
      active: false,
      expired: false,
      lastUserUnboundAt: null,
      nextUnbindAvailableAt: null,
      remainingMs: 0,
      remainingSeconds: 0,
      formattedCountdown: '00:00:00',
      formattedUnlockTime: null,
      unlockTimeLabel: null,
      statusText: null,
    };
  }

  const expiresAtMs = unboundAtMs + USER_UNLINK_COOLDOWN_MS;
  const nextUnbindAvailableAt = new Date(expiresAtMs).toISOString();
  const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const rawRemainingMs = expiresAtMs - safeNowMs;

  if (rawRemainingMs <= 0) {
    return {
      hasUserUnbindHistory: true,
      active: false,
      expired: true,
      lastUserUnboundAt,
      nextUnbindAvailableAt,
      remainingMs: 0,
      remainingSeconds: 0,
      formattedCountdown: '00:00:00',
      formattedUnlockTime: null,
      unlockTimeLabel: null,
      statusText: 'Device unlink available again',
    };
  }

  const remainingMs = Math.min(USER_UNLINK_COOLDOWN_MS, Math.max(0, rawRemainingMs));
  const remainingSeconds = Math.min(
    24 * 60 * 60 - 1,
    Math.max(1, Math.floor(remainingMs / 1000))
  );
  const formattedCountdown = formatCooldownDurationHhMmSs(remainingSeconds);
  const formattedUnlockTime = formatLocalUnlockTime12Hour(expiresAtMs, safeNowMs);
  const unlockTimeLabel = `Next unlink available: ${formattedUnlockTime}`;

  return {
    hasUserUnbindHistory: true,
    active: true,
    expired: false,
    lastUserUnboundAt,
    nextUnbindAvailableAt,
    remainingMs,
    remainingSeconds,
    formattedCountdown,
    formattedUnlockTime,
    unlockTimeLabel,
    statusText: unlockTimeLabel,
  };
}

function formatDateDisplay(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return null;
  return new Intl.DateTimeFormat(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(parsed));
}

export const AccountDashboard: React.FC<AccountDashboardProps> = ({
  user,
  onBackHome,
  onSignOut,
  onSessionExpired,
  onUserUpdated,
}) => {
  const [dashboardUser, setDashboardUser] = useState<AuthenticatedUser>(user);
  const [licenseSummary, setLicenseSummary] = useState<UserLicenseSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  const [avatarFailed, setAvatarFailed] = useState(false);

  const [revealedKey, setRevealedKey] = useState<string | null>(null);
  const [revealingKey, setRevealingKey] = useState(false);
  const [revealError, setRevealError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState(false);

  const [showUnlinkModal, setShowUnlinkModal] = useState(false);
  const [unlinkingDevice, setUnlinkingDevice] = useState(false);
  const [unlinkError, setUnlinkError] = useState<string | null>(null);
  const [unlinkSuccessMessage, setUnlinkSuccessMessage] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const unlinkInFlightRef = useRef(false);

  const [paymentOrderId, setPaymentOrderId] = useState<string | null>(() =>
    typeof window !== 'undefined' ? extractVerifiedOrderIdFromSearch(window.location.search) : null
  );
  const [verifyingPayment, setVerifyingPayment] = useState(false);
  const [paymentReturnState, setPaymentReturnState] = useState<MappedPaymentUiState | null>(null);
  const verifiedOrderAttemptRef = useRef<string | null>(null);

  const shouldReduceMotion = useReducedMotion();

  useEffect(() => {
    setDashboardUser(user);
    setAvatarFailed(false);
  }, [user]);

  const fetchDashboard = useCallback(
    async (isManualRefresh = false) => {
      if (isManualRefresh) {
        setRefreshing(true);
      } else {
        setLoading(true);
      }
      setError(null);

      try {
        const res = await fetch('/api/account/dashboard', {
          method: 'GET',
          credentials: 'include',
          cache: 'no-store',
          headers: { Accept: 'application/json' },
        });

        if (res.status === 401) {
          onSessionExpired();
          return;
        }

        const data = (await res.json().catch(() => ({}))) as Partial<AccountDashboardPayload> & {
          error?: string;
        };

        if (!res.ok || !data.success || !data.user || !data.licenseSummary) {
          setError(data.error || 'Unable to load account details right now. Please try again.');
          return;
        }

        setDashboardUser(data.user);
        onUserUpdated(data.user);
        setLicenseSummary(data.licenseSummary);
        setNowMs(Date.now());
        setRevealedKey(null);
        setRevealError(null);
      } catch {
        setError('Network error while loading your Zoya Voice Assistant account. Please check your connection.');
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [onSessionExpired, onUserUpdated]
  );

  useEffect(() => {
    fetchDashboard(false);
  }, [fetchDashboard]);

  const stripOrderIdParam = useCallback(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    if (!params.has('order_id')) return;
    params.delete('order_id');
    const query = params.toString();
    const cleanUrl = `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`;
    window.history.replaceState(window.history.state, '', cleanUrl);
  }, []);

  const verifyReturnedOrder = useCallback(
    async (orderId: string) => {
      setVerifyingPayment(true);
      try {
        const result = await verifyCashfreeOrderWithBackend(orderId);
        if (!result.ok) {
          if (result.status === 401) {
            onSessionExpired();
            return;
          }
          if (
            result.code === 'DUPLICATE_PAYMENT' ||
            result.code === 'LICENSE_ALREADY_PURCHASED'
          ) {
            setPaymentReturnState({
              kind: 'already_owned',
              title: 'Already Purchased',
              message:
                'Your Google account already has a fulfilled Zoya Lifetime License. It is shown below.',
              terminal: true,
            });
            stripOrderIdParam();
            setPaymentOrderId(null);
            await fetchDashboard(true);
            return;
          }
          if (result.order) {
            const mapped = mapVerifiedOrderToUiState(result.order);
            setPaymentReturnState(mapped);
            if (mapped.terminal) {
              stripOrderIdParam();
              setPaymentOrderId(null);
            }
            if (mapped.kind === 'success' || mapped.kind === 'already_owned') {
              await fetchDashboard(true);
            }
            return;
          }
          setPaymentReturnState({
            kind: 'pending',
            title: 'Payment Verification Pending',
            message: result.error,
            terminal: false,
          });
          return;
        }

        const mapped = mapVerifiedOrderToUiState(result.order);
        setPaymentReturnState(mapped);
        if (mapped.terminal) {
          stripOrderIdParam();
          setPaymentOrderId(null);
        }
        if (mapped.kind === 'success' || mapped.kind === 'already_owned') {
          await fetchDashboard(true);
        }
      } finally {
        setVerifyingPayment(false);
      }
    },
    [fetchDashboard, onSessionExpired, stripOrderIdParam]
  );

  useEffect(() => {
    if (!paymentOrderId) return;
    if (verifiedOrderAttemptRef.current === paymentOrderId) return;
    verifiedOrderAttemptRef.current = paymentOrderId;
    void verifyReturnedOrder(paymentOrderId);
  }, [paymentOrderId, verifyReturnedOrder]);

  const authoritativeLastUserUnboundAt = resolveAuthoritativeUserUnboundAt(
    licenseSummary?.license
  );

  useEffect(() => {
    if (!authoritativeLastUserUnboundAt) return;
    const unboundAtMs = Date.parse(authoritativeLastUserUnboundAt);
    if (!Number.isFinite(unboundAtMs)) return;

    const expiresAtMs = unboundAtMs + USER_UNLINK_COOLDOWN_MS;
    setNowMs(Date.now());

    if (Date.now() >= expiresAtMs) {
      return;
    }

    const timerId = window.setInterval(() => {
      const currentNow = Date.now();
      setNowMs(currentNow);
      if (currentNow >= expiresAtMs) {
        window.clearInterval(timerId);
      }
    }, 1000);

    return () => {
      window.clearInterval(timerId);
    };
  }, [authoritativeLastUserUnboundAt]);

  const cooldownUiState = computeUnlinkCooldownUiState(authoritativeLastUserUnboundAt, nowMs);

  const handleToggleRevealKey = async () => {
    const license = licenseSummary?.license;
    if (!license) return;

    if (revealedKey) {
      setRevealedKey(null);
      setRevealError(null);
      return;
    }

    if (revealingKey) return;
    setRevealingKey(true);
    setRevealError(null);

    try {
      const res = await fetch('/api/account/license/reveal', {
        method: 'POST',
        credentials: 'include',
        cache: 'no-store',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ licenseId: license.id }),
      });

      if (res.status === 401) {
        onSessionExpired();
        return;
      }

      const data = (await res.json().catch(() => ({}))) as {
        success?: boolean;
        licenseKey?: string;
        error?: string;
      };

      if (!res.ok || !data.success || !data.licenseKey) {
        setRevealError(data.error || 'Unable to reveal license key.');
        return;
      }

      setRevealedKey(data.licenseKey);
    } catch {
      setRevealError('Network error while retrieving your license key.');
    } finally {
      setRevealingKey(false);
    }
  };

  const handleCopyKey = async (textToCopy: string) => {
    try {
      await navigator.clipboard.writeText(textToCopy);
      setCopiedKey(true);
      window.setTimeout(() => setCopiedKey(false), 2000);
    } catch {
      // Clipboard API unavailable
    }
  };

  const handleSignOutClick = async () => {
    if (signingOut) return;
    setSigningOut(true);
    try {
      await onSignOut();
    } finally {
      setSigningOut(false);
    }
  };

  const canShowUnlinkDeviceAction = Boolean(
    licenseSummary?.license &&
      licenseSummary.license.licenseType === 'Lifetime' &&
      licenseSummary.license.status === 'active' &&
      licenseSummary.license.linkedDevice &&
      licenseSummary.license.linkedDevice.deviceModel
  );

  const canUnlinkDeviceNow = canShowUnlinkDeviceAction && !cooldownUiState.active;

  const handleOpenUnlinkModal = () => {
    if (!canUnlinkDeviceNow || unlinkingDevice || unlinkInFlightRef.current) return;
    setUnlinkError(null);
    setUnlinkSuccessMessage(null);
    setShowUnlinkModal(true);
  };

  const handleCloseUnlinkModal = () => {
    if (unlinkingDevice || unlinkInFlightRef.current) return;
    setShowUnlinkModal(false);
    setUnlinkError(null);
  };

  const handleConfirmUnlinkDevice = async () => {
    if (!canUnlinkDeviceNow || unlinkingDevice || unlinkInFlightRef.current) return;
    unlinkInFlightRef.current = true;
    setUnlinkingDevice(true);
    setUnlinkError(null);
    setUnlinkSuccessMessage(null);

    try {
      const res = await fetch('/api/account/license/unbind', {
        method: 'POST',
        credentials: 'include',
        cache: 'no-store',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({}),
      });

      if (res.status === 401) {
        setShowUnlinkModal(false);
        onSessionExpired();
        return;
      }

      const data = (await res.json().catch(() => ({}))) as {
        success?: boolean;
        message?: string;
        licenseSummary?: UserLicenseSummary;
        error?: string;
      };

      if (!res.ok || !data.success || !data.licenseSummary) {
        setUnlinkError(
          data.error || 'Unable to unlink your Android device right now. Please try again.'
        );
        return;
      }

      setLicenseSummary(data.licenseSummary);
      setNowMs(Date.now());
      setShowUnlinkModal(false);
      setUnlinkSuccessMessage(
        data.message ||
          'Your Android device has been unlinked. Your Lifetime license entitlement remains intact and is ready to activate on a replacement Android device.'
      );
    } catch {
      setUnlinkError('Network error while unlinking your Android device. Please try again.');
    } finally {
      unlinkInFlightRef.current = false;
      setUnlinkingDevice(false);
    }
  };

  const userInitial = (dashboardUser.name || dashboardUser.email || 'Z').charAt(0).toUpperCase();
  const memberSince = formatDateDisplay(dashboardUser.createdAt);
  const lastSignIn = formatDateDisplay(dashboardUser.lastLoginAt);

  const renderStatusBadge = (status: UserLicenseSummary['status']) => {
    if (status === 'active') {
      return (
        <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-emerald-500/12 text-emerald-700 border border-emerald-500/25">
          <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" aria-hidden="true" />
          Active
        </span>
      );
    }
    if (status === 'unactivated') {
      return (
        <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-amber-500/12 text-amber-700 border border-amber-500/25">
          <Clock className="w-3.5 h-3.5 text-amber-600" aria-hidden="true" />
          Issued · Ready to Activate
        </span>
      );
    }
    if (status === 'revoked') {
      return (
        <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-rose-500/12 text-rose-700 border border-rose-500/25">
          <XCircle className="w-3.5 h-3.5 text-rose-600" aria-hidden="true" />
          Revoked
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-zinc-500/10 text-zinc-700 border border-zinc-400/25">
        <KeyRound className="w-3.5 h-3.5 text-zinc-500" aria-hidden="true" />
        Not Purchased
      </span>
    );
  };

  return (
    <div className="min-h-screen w-full min-w-0 overflow-x-clip flex flex-col relative z-10">
      {/* Top Account Navigation Bar */}
      <header className="sticky top-0 z-40 bg-white/80 backdrop-blur-xl border-b border-pink-200/75 shadow-[0_8px_30px_rgba(219,39,119,0.05)]">
        <div className="max-w-5xl xl:max-w-6xl mx-auto px-3 sm:px-6 lg:px-8 h-16 flex items-center justify-between gap-2.5 sm:gap-4">
          <div className="flex items-center gap-2.5 sm:gap-3 min-w-0">
            <button
              type="button"
              onClick={onBackHome}
              className="inline-flex items-center gap-1.5 sm:gap-2 px-3 py-2 min-h-[44px] rounded-xl text-xs sm:text-sm font-medium text-zinc-700 hover:text-pink-600 hover:bg-pink-50/70 border border-pink-200/70 transition-colors cursor-pointer shrink-0"
            >
              <ArrowLeft className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span className="hidden sm:inline">Back to Website</span>
              <span className="sm:hidden">Home</span>
            </button>
            <div className="hidden md:flex items-center gap-2 pl-2 border-l border-pink-100 min-w-0">
              <ZoyaLogo size="xs" showText={false} />
              <span className="text-sm font-bold text-zinc-900 tracking-tight truncate">
                Zoya Voice Assistant Account
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2 sm:gap-2.5 shrink-0">
            <button
              type="button"
              onClick={() => fetchDashboard(true)}
              disabled={refreshing || loading}
              className="inline-flex items-center justify-center p-2.5 min-h-[44px] min-w-[44px] rounded-xl text-zinc-600 hover:text-pink-600 hover:bg-pink-50/80 border border-pink-200/70 transition-colors cursor-pointer disabled:opacity-50"
              aria-label="Refresh account status"
              title="Refresh account status"
            >
              <RefreshCw
                className={`w-4 h-4 ${refreshing ? 'animate-spin text-pink-600' : ''}`}
                aria-hidden="true"
              />
            </button>

            <button
              type="button"
              onClick={handleSignOutClick}
              disabled={signingOut}
              className="inline-flex items-center gap-1.5 sm:gap-2 px-3 sm:px-3.5 py-2 min-h-[44px] rounded-xl text-xs sm:text-sm font-semibold text-rose-700 bg-rose-50/80 hover:bg-rose-100/90 border border-rose-200/80 transition-colors cursor-pointer disabled:opacity-60"
            >
              {signingOut ? (
                <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
              ) : (
                <LogOut className="w-4 h-4" aria-hidden="true" />
              )}
              <span>Sign Out</span>
            </button>
          </div>
        </div>
      </header>

      {/* Main Dashboard Content */}
      <main className="flex-1 max-w-5xl xl:max-w-6xl w-full mx-auto px-3 sm:px-6 lg:px-8 py-6 sm:py-10 lg:py-12 min-w-0">
        <motion.div
          initial={shouldReduceMotion ? { opacity: 1, y: 0 } : { opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.35, ease: [0.16, 1, 0.3, 1] }}
          className="space-y-6 sm:space-y-8"
        >
          {/* Welcome Header */}
          <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4">
            <div className="min-w-0">
              <p className="text-[11px] sm:text-xs font-semibold uppercase tracking-[0.18em] text-pink-600 mb-1.5">
                Zoya Voice Assistant Account Dashboard
              </p>
              <h1 className="text-fluid-h2 font-extrabold tracking-tight text-zinc-900 break-words">
                Welcome back, {dashboardUser.name}
              </h1>
              <p className="mt-1 text-[13px] sm:text-sm text-zinc-600">
                Manage your verified Google account details and inspect your Zoya AI license status.
              </p>
            </div>
            <div className="inline-flex items-center gap-2 px-3.5 py-2 rounded-2xl bg-white/80 border border-pink-200/75 text-xs font-medium text-zinc-700 self-start sm:self-auto shrink-0">
              <ShieldCheck className="w-4 h-4 text-emerald-600 shrink-0" aria-hidden="true" />
              <span>Verified Google Session</span>
            </div>
          </div>

          {error && (
            <div
              role="alert"
              className="rounded-2xl bg-rose-50/95 border border-rose-200 p-4 flex flex-col sm:flex-row sm:items-center gap-3 text-sm text-rose-800"
            >
              <div className="flex items-start gap-3 flex-1 min-w-0">
                <AlertCircle className="w-5 h-5 text-rose-600 shrink-0 mt-0.5" aria-hidden="true" />
                <div className="min-w-0">
                  <p className="font-semibold">Unable to refresh account data</p>
                  <p className="text-xs text-rose-700 mt-0.5 break-words">{error}</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => fetchDashboard(true)}
                className="px-3.5 py-2 min-h-[44px] sm:min-h-[38px] rounded-xl text-xs font-semibold bg-white text-rose-700 border border-rose-200 hover:bg-rose-100/60 transition-colors cursor-pointer shrink-0 self-start sm:self-auto"
              >
                Retry
              </button>
            </div>
          )}

          {(verifyingPayment || paymentReturnState) && (
            <div
              role={paymentReturnState?.kind === 'error' ? 'alert' : 'status'}
              className={`rounded-2xl border p-4 flex flex-col sm:flex-row sm:items-center gap-3 text-sm ${
                verifyingPayment || paymentReturnState?.kind === 'pending'
                  ? 'bg-amber-50/95 border-amber-200 text-amber-900'
                  : paymentReturnState?.kind === 'success' ||
                      paymentReturnState?.kind === 'already_owned'
                    ? 'bg-emerald-50/95 border-emerald-200 text-emerald-900'
                    : 'bg-rose-50/95 border-rose-200 text-rose-900'
              }`}
            >
              <div className="flex items-start gap-3 flex-1 min-w-0">
                {verifyingPayment ? (
                  <Loader2 className="w-5 h-5 text-amber-600 animate-spin shrink-0 mt-0.5" aria-hidden="true" />
                ) : paymentReturnState?.kind === 'success' ||
                  paymentReturnState?.kind === 'already_owned' ? (
                  <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0 mt-0.5" aria-hidden="true" />
                ) : paymentReturnState?.kind === 'pending' ? (
                  <Clock className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" aria-hidden="true" />
                ) : (
                  <AlertCircle className="w-5 h-5 text-rose-600 shrink-0 mt-0.5" aria-hidden="true" />
                )}
                <div className="min-w-0">
                  <p className="font-semibold">
                    {verifyingPayment
                      ? 'Verifying Your Payment...'
                      : paymentReturnState?.title}
                  </p>
                  <p className="text-xs mt-0.5 break-words">
                    {verifyingPayment
                      ? 'Confirming your ₹299 payment directly with the Zoya server. Please wait.'
                      : paymentReturnState?.message}
                  </p>
                </div>
              </div>
              {!verifyingPayment && paymentReturnState?.kind === 'pending' && paymentOrderId && (
                <button
                  type="button"
                  onClick={() => void verifyReturnedOrder(paymentOrderId)}
                  className="px-3.5 py-2 min-h-[44px] sm:min-h-[38px] rounded-xl text-xs font-semibold bg-white text-amber-900 border border-amber-300 hover:bg-amber-100/60 transition-colors cursor-pointer shrink-0 self-start sm:self-auto"
                >
                  Check Status
                </button>
              )}
            </div>
          )}

          {/* Grid: Profile Card + License Management Card */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 sm:gap-6">
            {/* 1. Account Profile Card */}
            <section
              aria-labelledby="account-profile-heading"
              className="lg:col-span-5 glass-panel rounded-2xl sm:rounded-3xl p-4 sm:p-6 lg:p-7 flex flex-col justify-between min-w-0"
            >
              <div>
                <div className="flex items-center justify-between gap-2 pb-4 border-b border-pink-100">
                  <div className="flex items-center gap-2">
                    <UserIcon className="w-4 h-4 text-pink-600" aria-hidden="true" />
                    <h2
                      id="account-profile-heading"
                      className="text-sm font-bold uppercase tracking-wider text-zinc-700"
                    >
                      Account Details
                    </h2>
                  </div>
                  <span className="text-[11px] font-semibold px-2.5 py-0.5 rounded-full bg-pink-50 text-pink-700 border border-pink-200/80">
                    Google OAuth
                  </span>
                </div>

                {/* Avatar & Primary Identity */}
                <div className="mt-6 flex items-center gap-4">
                  <div className="relative w-16 h-16 rounded-2xl overflow-hidden shrink-0 border-2 border-pink-200/90 bg-gradient-to-br from-pink-500 to-rose-500 flex items-center justify-center shadow-md">
                    {dashboardUser.picture && !avatarFailed ? (
                      <img
                        src={dashboardUser.picture}
                        alt={`${dashboardUser.name} profile picture`}
                        referrerPolicy="no-referrer"
                        onError={() => setAvatarFailed(true)}
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      <span className="text-xl font-bold text-white">{userInitial}</span>
                    )}
                  </div>

                  <div className="min-w-0 flex-1">
                    <h3 className="text-lg font-bold text-zinc-900 truncate">
                      {dashboardUser.name}
                    </h3>
                    <p className="text-sm text-zinc-600 truncate">{dashboardUser.email}</p>
                    {dashboardUser.emailVerified && (
                      <span className="mt-1.5 inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700">
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" aria-hidden="true" />
                        Verified email address
                      </span>
                    )}
                  </div>
                </div>

                {/* Verified Metadata List */}
                <dl className="mt-6 space-y-3 text-xs sm:text-sm">
                  <div className="flex items-start justify-between gap-3 p-3 rounded-2xl bg-pink-50/45 border border-pink-100/80">
                    <dt className="flex items-center gap-2 text-zinc-500 shrink-0">
                      <Mail className="w-4 h-4 text-pink-500" aria-hidden="true" />
                      <span>Email</span>
                    </dt>
                    <dd className="min-w-0 font-medium text-zinc-900 text-right break-all">
                      {dashboardUser.email}
                    </dd>
                  </div>

                  <div className="flex items-start justify-between gap-3 p-3 rounded-2xl bg-pink-50/45 border border-pink-100/80">
                    <dt className="flex items-center gap-2 text-zinc-500 shrink-0">
                      <Fingerprint className="w-4 h-4 text-pink-500" aria-hidden="true" />
                      <span>Account ID</span>
                    </dt>
                    <dd className="min-w-0 font-mono text-xs text-zinc-800 text-right break-all">
                      {dashboardUser.id}
                    </dd>
                  </div>

                  {memberSince && (
                    <div className="flex items-center justify-between gap-3 px-3 py-2 text-xs text-zinc-600">
                      <dt>Account Created</dt>
                      <dd className="font-medium text-zinc-800 text-right">{memberSince}</dd>
                    </div>
                  )}

                  {lastSignIn && (
                    <div className="flex items-center justify-between gap-3 px-3 py-2 text-xs text-zinc-600">
                      <dt>Last Sign-In</dt>
                      <dd className="font-medium text-zinc-800 text-right">{lastSignIn}</dd>
                    </div>
                  )}
                </dl>
              </div>
            </section>

            {/* 2. License Management Card */}
            <section
              aria-labelledby="license-management-heading"
              className="lg:col-span-7 glass-panel rounded-2xl sm:rounded-3xl p-4 sm:p-6 lg:p-7 flex flex-col justify-between min-w-0"
            >
              <div>
                <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-pink-100">
                  <div className="flex items-center gap-2">
                    <KeyRound className="w-4 h-4 text-pink-600" aria-hidden="true" />
                    <h2
                      id="license-management-heading"
                      className="text-sm font-bold uppercase tracking-wider text-zinc-700"
                    >
                      License Status
                    </h2>
                  </div>

                  {!loading && licenseSummary && renderStatusBadge(licenseSummary.status)}
                </div>

                {loading ? (
                  <div className="py-14 flex flex-col items-center justify-center text-center text-zinc-500 gap-3">
                    <Loader2 className="w-7 h-7 text-pink-500 animate-spin" aria-hidden="true" />
                    <p className="text-sm font-medium">Verifying your Zoya AI license status...</p>
                  </div>
                ) : licenseSummary && licenseSummary.license ? (
                  <div className="mt-5 sm:mt-6 space-y-5">
                    {/* License Overview */}
                    <div className="rounded-2xl bg-gradient-to-br from-[#140e21] via-[#1c132d] to-[#130d1f] text-white p-4 sm:p-6 border border-pink-400/20 shadow-lg relative overflow-hidden">
                      <div
                        aria-hidden="true"
                        className="pointer-events-none absolute -top-12 -right-12 w-40 h-40 rounded-full bg-pink-500/20 blur-2xl"
                      />
                      <div className="relative z-10 flex flex-col gap-3.5 sm:gap-4">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-[11px] sm:text-xs font-semibold uppercase tracking-[0.16em] text-pink-300">
                            Zoya AI · {licenseSummary.license.licenseType} License
                          </span>
                          <span className="text-[11px] text-zinc-400">
                            Linked via{' '}
                            {licenseSummary.license.matchMethod === 'user_sub'
                              ? 'Google Account'
                              : 'Verified Email'}
                          </span>
                        </div>

                        {/* License Key Row */}
                        <div className="flex flex-wrap items-center justify-between gap-2.5 sm:gap-3 bg-white/[0.06] border border-white/10 rounded-xl px-3 sm:px-4 py-2.5 sm:py-3">
                          <code className="font-mono text-[13px] min-[375px]:text-sm sm:text-base tracking-wider text-white select-all break-all min-w-0">
                            {revealedKey || licenseSummary.license.maskedKey}
                          </code>

                          <div className="flex items-center gap-2 shrink-0">
                            {licenseSummary.license.canRevealKey && (
                              <button
                                type="button"
                                onClick={handleToggleRevealKey}
                                disabled={revealingKey}
                                className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[44px] sm:min-h-[38px] rounded-lg text-xs font-semibold bg-white/10 hover:bg-white/20 text-white transition-colors cursor-pointer disabled:opacity-60"
                              >
                                {revealingKey ? (
                                  <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                                ) : revealedKey ? (
                                  <EyeOff className="w-3.5 h-3.5" aria-hidden="true" />
                                ) : (
                                  <Eye className="w-3.5 h-3.5" aria-hidden="true" />
                                )}
                                <span>{revealedKey ? 'Hide' : 'Reveal'}</span>
                              </button>
                            )}

                            {revealedKey && (
                              <button
                                type="button"
                                onClick={() => handleCopyKey(revealedKey)}
                                className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[44px] sm:min-h-[38px] rounded-lg text-xs font-semibold bg-pink-500/80 hover:bg-pink-500 text-white transition-colors cursor-pointer"
                              >
                                {copiedKey ? (
                                  <Check className="w-3.5 h-3.5" aria-hidden="true" />
                                ) : (
                                  <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                                )}
                                <span>{copiedKey ? 'Copied' : 'Copy'}</span>
                              </button>
                            )}
                          </div>
                        </div>

                        {revealError && (
                          <p className="text-xs text-rose-300 flex items-center gap-1.5">
                            <AlertCircle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                            <span>{revealError}</span>
                          </p>
                        )}
                      </div>
                    </div>

                    {/* Device Activation & Binding Info */}
                    <div className="rounded-2xl bg-pink-50/45 border border-pink-100 p-4 sm:p-5 space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2 text-sm font-bold text-zinc-900">
                          <Smartphone className="w-4 h-4 text-pink-600" aria-hidden="true" />
                          <span>Device Activation</span>
                        </div>
                      </div>

                      {unlinkSuccessMessage && (
                        <div
                          role="status"
                          data-testid="unlink-device-success-banner"
                          className="rounded-xl bg-emerald-50/95 border border-emerald-200 p-3 flex items-start gap-2.5 text-xs text-emerald-800"
                        >
                          <CheckCircle2
                            className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5"
                            aria-hidden="true"
                          />
                          <p className="leading-relaxed">{unlinkSuccessMessage}</p>
                        </div>
                      )}

                      {licenseSummary.license.status !== 'revoked' && cooldownUiState.active && (
                        <div
                          role="status"
                          aria-live="polite"
                          data-testid="unlink-cooldown-countdown"
                          className="rounded-xl bg-amber-50/95 border border-amber-200 p-3.5 flex items-start gap-2.5 text-xs text-amber-900"
                        >
                          <Clock
                            className="w-4 h-4 text-amber-600 shrink-0 mt-0.5"
                            aria-hidden="true"
                          />
                          <div className="space-y-1 flex-1">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <p
                                data-testid="unlink-cooldown-unlock-time"
                                className="font-bold text-amber-950 text-xs sm:text-sm"
                              >
                                Next unlink available: {cooldownUiState.formattedUnlockTime}
                              </p>
                              <p
                                data-testid="unlink-cooldown-timer-text"
                                className="font-semibold text-amber-900"
                              >
                                Next device unlink available in:{' '}
                                <span className="font-mono font-bold tracking-wider">
                                  {cooldownUiState.formattedCountdown}
                                </span>
                              </p>
                            </div>
                            <p className="text-amber-800/90 leading-relaxed">
                              {licenseSummary.license.linkedDevice
                                ? 'Self-service device unlink is temporarily unavailable during the 24-hour cooldown after your last unlink.'
                                : '24-hour self-unlink cooldown is active. You can still activate this Lifetime license key on your replacement Android phone at any time.'}
                            </p>
                          </div>
                        </div>
                      )}

                      {licenseSummary.license.status !== 'revoked' && cooldownUiState.expired && (
                        <div
                          role="status"
                          data-testid="unlink-cooldown-expired"
                          className="rounded-xl bg-emerald-50/90 border border-emerald-200/90 p-3 flex items-center gap-2.5 text-xs text-emerald-900"
                        >
                          <CheckCircle2
                            className="w-4 h-4 text-emerald-600 shrink-0"
                            aria-hidden="true"
                          />
                          <span className="font-semibold">Device unlink available again</span>
                        </div>
                      )}

                      {licenseSummary.license.linkedDevice ? (
                        <div className="space-y-3">
                          <dl className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs sm:text-sm">
                            <div className="p-3 rounded-xl bg-white/80 border border-pink-100">
                              <dt className="text-xs text-zinc-500">Bound Android Device</dt>
                              <dd
                                data-testid="bound-android-device-model"
                                className="mt-0.5 font-semibold text-zinc-900"
                              >
                                {licenseSummary.license.linkedDevice.deviceModel}
                              </dd>
                            </div>

                            <div className="p-3 rounded-xl bg-white/80 border border-pink-100">
                              <dt className="text-xs text-zinc-500">Activated On</dt>
                              <dd className="mt-0.5 font-semibold text-zinc-900">
                                {formatDateDisplay(
                                  licenseSummary.license.activatedAt ||
                                    licenseSummary.license.linkedDevice.linkedAt
                                ) || 'Verified'}
                              </dd>
                            </div>

                            {licenseSummary.license.linkedDevice.androidVersion && (
                              <div className="p-3 rounded-xl bg-white/80 border border-pink-100">
                                <dt className="text-xs text-zinc-500">Android Version</dt>
                                <dd className="mt-0.5 font-medium text-zinc-800">
                                  {licenseSummary.license.linkedDevice.androidVersion}
                                </dd>
                              </div>
                            )}

                            {licenseSummary.license.lastSeenAt && (
                              <div className="p-3 rounded-xl bg-white/80 border border-pink-100">
                                <dt className="text-xs text-zinc-500">Last Verified</dt>
                                <dd className="mt-0.5 font-medium text-zinc-800">
                                  {formatDateDisplay(licenseSummary.license.lastSeenAt)}
                                </dd>
                              </div>
                            )}
                          </dl>

                          {canShowUnlinkDeviceAction && (
                            <div className="pt-2 border-t border-pink-100/80 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                              {cooldownUiState.active ? (
                                <p
                                  data-testid="unlink-device-cooldown-explanation"
                                  className="text-xs text-amber-800 leading-relaxed"
                                >
                                  Another self-unlink for{' '}
                                  <strong className="font-semibold text-zinc-900">
                                    {licenseSummary.license.linkedDevice.deviceModel}
                                  </strong>{' '}
                                  is temporarily unavailable during the 24-hour cooldown (
                                  <strong className="font-semibold text-amber-950">
                                    Next unlink available: {cooldownUiState.formattedUnlockTime}
                                  </strong>
                                  ).
                                </p>
                              ) : (
                                <p className="text-xs text-zinc-600 leading-relaxed">
                                  Moving to a replacement phone? Unlink{' '}
                                  <strong className="font-semibold text-zinc-900">
                                    {licenseSummary.license.linkedDevice.deviceModel}
                                  </strong>{' '}
                                  to activate this Lifetime key on another Android device.
                                </p>
                              )}
                              <button
                                type="button"
                                data-testid="unlink-device-button"
                                onClick={handleOpenUnlinkModal}
                                disabled={unlinkingDevice || cooldownUiState.active}
                                aria-disabled={unlinkingDevice || cooldownUiState.active}
                                className="inline-flex items-center justify-center gap-2 px-3.5 py-2 min-h-[44px] sm:min-h-[40px] rounded-xl text-xs font-semibold text-rose-700 bg-white hover:bg-rose-50 border border-rose-200/90 transition-colors cursor-pointer shrink-0 disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-white"
                              >
                                <Unlink className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                                <span>Unlink This Device</span>
                              </button>
                            </div>
                          )}
                        </div>
                      ) : (
                        <p className="text-xs sm:text-sm text-zinc-600 leading-relaxed">
                          {licenseSummary.license.status === 'revoked'
                            ? 'This license has been revoked and is no longer active on any device.'
                            : 'This license has not been activated on an Android device yet. Enter your license key inside the official Zoya AI Android app to activate it.'}
                        </p>
                      )}
                    </div>
                  </div>
                ) : (
                  /* No License Linked / Not Purchased */
                  <div className="mt-6 rounded-2xl bg-pink-50/45 border border-pink-100 p-5 sm:p-7 text-center">
                    <div className="w-12 h-12 rounded-2xl bg-white border border-pink-200/80 shadow-xs mx-auto flex items-center justify-center mb-4">
                      <KeyRound className="w-6 h-6 text-pink-500" aria-hidden="true" />
                    </div>
                    <h3 className="text-base sm:text-lg font-bold text-zinc-900">
                      No Zoya AI License Linked Yet
                    </h3>
                    <p className="mt-2 text-xs sm:text-sm text-zinc-600 max-w-md mx-auto leading-relaxed break-words">
                      We checked your verified Google account ({dashboardUser.email}) and did not
                      find an active Zoya AI Lifetime License linked to it yet.
                    </p>
                    <p className="mt-3 text-xs text-zinc-500 max-w-md mx-auto leading-relaxed">
                      If a lifetime license is issued to your verified email address, it will appear
                      here automatically with your activation and device status.
                    </p>
                  </div>
                )}
              </div>

              {/* Footer Security Note */}
              <div className="mt-6 pt-4 border-t border-pink-100 flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-500">
                <span className="inline-flex items-center gap-1.5">
                  <ShieldCheck className="w-3.5 h-3.5 text-pink-500 shrink-0" aria-hidden="true" />
                  <span>License records are verified directly on the Zoya Voice Assistant server.</span>
                </span>
                <button
                  type="button"
                  onClick={onBackHome}
                  className="font-semibold text-pink-600 hover:text-pink-700 hover:underline cursor-pointer min-h-[44px] sm:min-h-[36px] inline-flex items-center"
                >
                  Download Zoya APK →
                </button>
              </div>
            </section>
          </div>
        </motion.div>
      </main>

      {/* Confirmation Popup: Unlink Android Device? */}
      {showUnlinkModal && canUnlinkDeviceNow && licenseSummary?.license?.linkedDevice && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="unlink-android-device-modal-title"
          data-testid="unlink-device-confirm-backdrop"
          onClick={handleCloseUnlinkModal}
          className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-zinc-950/60 backdrop-blur-xs"
        >
          <div
            data-testid="unlink-device-confirm-modal"
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md max-h-[90dvh] overflow-y-auto rounded-2xl sm:rounded-3xl bg-white border border-pink-200/90 p-4 sm:p-6 shadow-2xl space-y-4 text-zinc-900"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-10 h-10 rounded-2xl bg-rose-50 border border-rose-200 flex items-center justify-center text-rose-600 shrink-0">
                  <Unlink className="w-5 h-5" aria-hidden="true" />
                </div>
                <div className="min-w-0">
                  <h3
                    id="unlink-android-device-modal-title"
                    className="text-base sm:text-lg font-bold text-zinc-900"
                  >
                    Unlink Android Device?
                  </h3>
                  <p className="text-xs text-zinc-500 break-words">
                    Bound Device:{' '}
                    <strong
                      data-testid="unlink-modal-device-model"
                      className="font-semibold text-zinc-800"
                    >
                      {licenseSummary.license.linkedDevice.deviceModel}
                    </strong>
                  </p>
                </div>
              </div>

              <button
                type="button"
                data-testid="close-unlink-device-modal-button"
                onClick={handleCloseUnlinkModal}
                disabled={unlinkingDevice}
                aria-label="Close confirmation dialog"
                className="p-2 min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl text-zinc-400 hover:text-zinc-700 hover:bg-zinc-100 transition-colors cursor-pointer disabled:opacity-50 shrink-0"
              >
                <X className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>

            <div className="p-3.5 rounded-2xl bg-pink-50/60 border border-pink-100 text-xs text-zinc-700 space-y-2 leading-relaxed">
              <div className="flex items-center justify-between gap-2 pb-2 border-b border-pink-100">
                <span className="text-zinc-500">Currently Bound Model</span>
                <strong className="font-semibold text-zinc-900 text-right break-words">
                  {licenseSummary.license.linkedDevice.deviceModel}
                </strong>
              </div>
              <ul className="list-disc pl-4 space-y-1 text-zinc-700">
                <li>This will release the currently bound Android device.</li>
                <li>The Lifetime license entitlement will remain intact.</li>
                <li>The same license key can be activated on a replacement Android device.</li>
                <li>The previous device will no longer be authorized.</li>
              </ul>
            </div>

            <div
              data-testid="unlink-cooldown-warning-section"
              className="p-3.5 rounded-2xl bg-amber-50/90 border border-amber-200/90 text-xs text-amber-950 space-y-1.5 leading-relaxed"
            >
              <div className="flex items-center gap-2 font-bold text-amber-900">
                <Clock className="w-4 h-4 text-amber-600 shrink-0" aria-hidden="true" />
                <span>24-Hour Unlink Cooldown Policy</span>
              </div>
              <ul className="list-disc pl-4 space-y-1 text-amber-900/90">
                <li>
                  After unlinking this device, you can activate the same Lifetime license key on a
                  replacement Android phone.
                </li>
                <li>
                  After every successful user-initiated unlink, you must wait{' '}
                  <strong>24 hours</strong> before the next device unlink.
                </li>
                <li>
                  The 24-hour cooldown starts immediately from the exact moment the unlink is
                  successfully completed.
                </li>
                <li>You cannot unlink a device again while the 24-hour cooldown is active.</li>
              </ul>
            </div>

            {unlinkError && (
              <div
                role="alert"
                data-testid="unlink-device-error-alert"
                className="p-3 rounded-xl bg-rose-50 border border-rose-200 flex items-start gap-2 text-xs text-rose-700"
              >
                <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" aria-hidden="true" />
                <span>{unlinkError}</span>
              </div>
            )}

            <div className="flex flex-col-reverse sm:flex-row items-stretch sm:items-center justify-end gap-2.5 pt-1">
              <button
                type="button"
                data-testid="cancel-unlink-device-button"
                onClick={handleCloseUnlinkModal}
                disabled={unlinkingDevice}
                className="px-4 py-2.5 min-h-[44px] rounded-xl text-xs font-semibold text-zinc-700 bg-zinc-100 hover:bg-zinc-200/80 transition-colors cursor-pointer disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="confirm-unlink-device-button"
                onClick={handleConfirmUnlinkDevice}
                disabled={unlinkingDevice}
                className="inline-flex items-center justify-center gap-2 px-4 py-2.5 min-h-[44px] rounded-xl text-xs font-semibold text-white bg-rose-600 hover:bg-rose-700 transition-colors cursor-pointer disabled:opacity-60"
              >
                {unlinkingDevice ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" aria-hidden="true" />
                ) : (
                  <Unlink className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                )}
                <span>{unlinkingDevice ? 'Unlinking...' : 'Confirm Unlink'}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
