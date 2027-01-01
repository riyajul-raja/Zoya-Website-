import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
  Key,
  Plus,
  Copy,
  Check,
  Search,
  RefreshCw,
  ShieldCheck,
  ShieldAlert,
  Clock,
  Ban,
  CheckCircle2,
  AlertCircle,
  Smartphone,
  Activity,
  FileText,
  ChevronRight,
  Loader2,
  Eye,
  EyeOff,
  Lock,
  Trash2,
  X,
} from 'lucide-react';
import type {
  LicenseRecord,
  LicenseSummaryStats,
  LicenseStatus,
} from '../../../server/licenses';

export const CANONICAL_OWNER_EMAIL = 'riyajulansari113b@gmail.com';
export const CANONICAL_OWNER_DEVICE_MODEL = 'Realme P1 5G';
export const CANONICAL_OWNER_HARDWARE_MODEL_CODE = 'RMX3870';

/**
 * Normalizes the verified Android hardware model identifier for the canonical owner's
 * Realme P1 5G (`"realme RMX3870"`, `"RMX3870"`, or `"Realme P1 5G"`) to `"Realme P1 5G"`.
 * All other model strings are returned unchanged.
 */
export function normalizeCanonicalOwnerDeviceModel(rawModel: string | null | undefined): string {
  const trimmed = typeof rawModel === 'string' ? rawModel.trim().replace(/\s+/g, ' ') : '';
  if (!trimmed) return '';
  if (
    trimmed === CANONICAL_OWNER_DEVICE_MODEL ||
    /^(?:realme\s+)?RMX3870$/i.test(trimmed)
  ) {
    return CANONICAL_OWNER_DEVICE_MODEL;
  }
  return trimmed;
}

export type AdminLicenseConfirmAction =
  | 'rebind'
  | 'revoke'
  | 'restore_device'
  | 'replace_key'
  | 'delete';

export interface OwnerDeviceRestorationDiagnosis {
  isCanonicalOwner: boolean;
  eligible: boolean;
  reason: string;
  recordedLastUnboundDeviceId: string | null;
  auditCorroboratedModel: string | null;
  rawAuditDeviceModel?: string | null;
}

/**
 * Inspects a license record and returns a detailed read-only diagnosis of whether
 * it satisfies every security condition for "Restore Owner Device (Realme P1 5G)".
 */
export function diagnoseOwnerDeviceRestorationEligibility(
  lic: LicenseRecord | null | undefined
): OwnerDeviceRestorationDiagnosis {
  if (!lic) {
    return {
      isCanonicalOwner: false,
      eligible: false,
      reason: 'No license selected.',
      recordedLastUnboundDeviceId: null,
      auditCorroboratedModel: null,
      rawAuditDeviceModel: null,
    };
  }

  const isCanonicalOwner =
    (lic.customerEmail || '').trim().toLowerCase() === CANONICAL_OWNER_EMAIL;
  if (!isCanonicalOwner) {
    return {
      isCanonicalOwner: false,
      eligible: false,
      reason: 'License does not belong to the canonical owner account.',
      recordedLastUnboundDeviceId: null,
      auditCorroboratedModel: null,
      rawAuditDeviceModel: null,
    };
  }

  if (lic.status === 'revoked') {
    return {
      isCanonicalOwner: true,
      eligible: false,
      reason: 'License is revoked.',
      recordedLastUnboundDeviceId: null,
      auditCorroboratedModel: null,
      rawAuditDeviceModel: null,
    };
  }

  if (lic.linkedDevice && lic.linkedDevice.deviceId) {
    return {
      isCanonicalOwner: true,
      eligible: false,
      reason: `License is already actively bound to ${lic.linkedDevice.deviceModel} (${lic.linkedDevice.deviceId}).`,
      recordedLastUnboundDeviceId: null,
      auditCorroboratedModel: lic.linkedDevice.deviceModel || null,
      rawAuditDeviceModel: lic.linkedDevice.deviceModel || null,
    };
  }

  const lastUnboundId =
    typeof lic.lastUnboundDeviceId === 'string' ? lic.lastUnboundDeviceId.trim() : '';
  if (!lastUnboundId) {
    return {
      isCanonicalOwner: true,
      eligible: false,
      reason:
        'Restore Owner Device (Realme P1 5G) is unavailable because lastUnboundDeviceId is not recorded on this license document (the license has no recorded previous device unbind to restore).',
      recordedLastUnboundDeviceId: null,
      auditCorroboratedModel: null,
      rawAuditDeviceModel: null,
    };
  }

  const entries = Array.isArray(lic.auditLog) ? [...lic.auditLog].reverse() : [];
  const patterns = [
    /Released from (.+?) \(([^()]+)\)\./i,
    /permanently bound to (.+?) \(([^()]+)\)\./i,
    /Verified owner device binding restored to (.+?) \(([^()]+)\)/i,
  ];

  let mismatchedModelFound: string | null = null;
  for (const entry of entries) {
    const details = typeof entry?.details === 'string' ? entry.details : '';
    for (const regex of patterns) {
      const match = details.match(regex);
      if (match) {
        const rawModel = match[1]?.trim() || '';
        const normalizedModel = normalizeCanonicalOwnerDeviceModel(rawModel);
        const id = match[2]?.trim() || '';
        if (id === lastUnboundId) {
          if (normalizedModel === CANONICAL_OWNER_DEVICE_MODEL) {
            return {
              isCanonicalOwner: true,
              eligible: true,
              reason:
                rawModel !== CANONICAL_OWNER_DEVICE_MODEL
                  ? `Eligible to restore verified ${CANONICAL_OWNER_DEVICE_MODEL} (${rawModel} · ${lastUnboundId}).`
                  : `Eligible to restore verified ${CANONICAL_OWNER_DEVICE_MODEL} (${lastUnboundId}).`,
              recordedLastUnboundDeviceId: lastUnboundId,
              auditCorroboratedModel: CANONICAL_OWNER_DEVICE_MODEL,
              rawAuditDeviceModel: rawModel,
            };
          }
          mismatchedModelFound = rawModel;
        }
      }
    }
  }

  return {
    isCanonicalOwner: true,
    eligible: false,
    reason: mismatchedModelFound
      ? `Restore Owner Device (Realme P1 5G) is unavailable because audit history for device ${lastUnboundId} recorded model "${mismatchedModelFound}" instead of "${CANONICAL_OWNER_DEVICE_MODEL}".`
      : `Restore Owner Device (Realme P1 5G) is unavailable because immutable audit history does not contain a corroborating "${CANONICAL_OWNER_DEVICE_MODEL}" entry for device ${lastUnboundId}.`,
    recordedLastUnboundDeviceId: lastUnboundId,
    auditCorroboratedModel: mismatchedModelFound,
    rawAuditDeviceModel: mismatchedModelFound,
  };
}

/**
 * Determines whether a license record in the Admin Portal is eligible for the
 * "Restore Owner Device (Realme P1 5G)" action:
 * - Must belong to the canonical owner account (`riyajulansari113b@gmail.com`)
 * - Must not be revoked and must not currently have an active bound device
 * - Must have a non-empty recorded `lastUnboundDeviceId`
 * - Must have immutable `auditLog` history corroborating `lastUnboundDeviceId` with model `"Realme P1 5G"` (or verified hardware identifier `"realme RMX3870"` / `"RMX3870"`)
 */
export function isEligibleForOwnerDeviceRestoration(lic: LicenseRecord | null | undefined): boolean {
  return diagnoseOwnerDeviceRestorationEligibility(lic).eligible;
}

interface LicenseManagerProps {
  token: string;
  onUnauthorized?: () => void;
}

export const LicenseManager: React.FC<LicenseManagerProps> = ({ token, onUnauthorized }) => {
  const [licenses, setLicenses] = useState<LicenseRecord[]>([]);
  const [stats, setStats] = useState<LicenseSummaryStats | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [fetchError, setFetchError] = useState<string | null>(null);

  // Generate License Form State
  const [customerName, setCustomerName] = useState('');
  const [customerEmail, setCustomerEmail] = useState('');
  const [generating, setGenerating] = useState(false);
  const [formFeedback, setFormFeedback] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  // One-time revealed plaintext key state (shown ONLY immediately after generation)
  const [newlyGeneratedKey, setNewlyGeneratedKey] = useState<{
    key: string;
    customerName: string;
    customerEmail: string;
    status: LicenseStatus;
  } | null>(null);
  const [copiedKey, setCopiedKey] = useState(false);

  // Known in-memory keys for newly generated items in this active session (never written to browser storage)
  const [knownKeys, setKnownKeys] = useState<Record<string, string>>({});

  // Decrypted plaintext keys retrieved on-demand from authenticated admin endpoint
  const [decryptedKeys, setDecryptedKeys] = useState<Record<string, string>>({});
  const [loadingKeyIds, setLoadingKeyIds] = useState<Record<string, boolean>>({});

  // Revealed state per license ID (toggled by Eye icon)
  const [revealedKeyIds, setRevealedKeyIds] = useState<Record<string, boolean>>({});

  // Copied confirmation feedback state per license ID
  const [copiedRowId, setCopiedRowId] = useState<string | null>(null);

  // Filter & Search State
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | LicenseStatus>('all');

  // Selected License for Details + Actions
  const [selectedLicenseId, setSelectedLicenseId] = useState<string | null>(null);

  // Modal Confirmation Dialog State for Unbind/Rebind, Revoke License, and Restore Owner Device
  const [confirmDialog, setConfirmDialog] = useState<{
    action: AdminLicenseConfirmAction;
    license: LicenseRecord;
  } | null>(null);
  const [confirmReason, setConfirmReason] = useState('');
  const [submittingAction, setSubmittingAction] = useState(false);
  const actionInFlightRef = useRef(false);

  // Action feedback inside details panel & directory-level feedback (e.g. after deleting a revoked license)
  const [actionFeedback, setActionFeedback] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);
  const [directoryFeedback, setDirectoryFeedback] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  const fetchLicenses = async () => {
    setLoading(true);
    setFetchError(null);
    try {
      const res = await fetch('/api/admin/licenses', {
        credentials: 'same-origin',
        cache: 'no-store',
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });
      if (res.status === 401) {
        onUnauthorized?.();
        return;
      }
      const rawText = await res.text();
      let data: any = {};
      try {
        data = rawText ? JSON.parse(rawText) : {};
      } catch {
        throw new Error(`Unexpected response from server (HTTP ${res.status}).`);
      }

      if (!res.ok || !data.success) {
        throw new Error(data.error || `Failed to load licenses (${res.status}).`);
      }

      const loadedLicenses: LicenseRecord[] = Array.isArray(data.licenses) ? data.licenses : [];
      setLicenses(loadedLicenses);
      if (data.stats) {
        setStats(data.stats);
      }
      // Keep details card hidden by default on page load; if a previously selected license no longer exists, clear selection
      setSelectedLicenseId((prevId) =>
        prevId && loadedLicenses.some((item) => item.id === prevId) ? prevId : null
      );
    } catch (err: unknown) {
      setFetchError(err instanceof Error ? err.message : 'Unable to fetch licenses.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchLicenses();
  }, [token]);

  const selectedLicense = useMemo(
    () => licenses.find((l) => l.id === selectedLicenseId) || null,
    [licenses, selectedLicenseId]
  );

  const filteredLicenses = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return licenses.filter((lic) => {
      if (statusFilter !== 'all' && lic.status !== statusFilter) {
        return false;
      }
      if (!q) return true;
      const fullKey = getFullKeyForLicense(lic);
      return (
        lic.customerName.toLowerCase().includes(q) ||
        lic.customerEmail.toLowerCase().includes(q) ||
        'zoya-xxxx-xxxx-xxxx'.includes(q) ||
        (fullKey && fullKey.toLowerCase().includes(q)) ||
        lic.maskedKey.toLowerCase().includes(q) ||
        lic.keyLastFour.toLowerCase().includes(q) ||
        lic.id.toLowerCase().includes(q) ||
        (lic.linkedDevice?.deviceModel && lic.linkedDevice.deviceModel.toLowerCase().includes(q)) ||
        (lic.linkedDevice?.deviceId && lic.linkedDevice.deviceId.toLowerCase().includes(q))
      );
    });
  }, [licenses, searchQuery, statusFilter, knownKeys, newlyGeneratedKey]);

  const handleGenerateLicense = async (e: React.FormEvent) => {
    e.preventDefault();
    if (generating) return;

    setFormFeedback(null);
    setActionFeedback(null);

    const trimmedName = customerName.trim();
    const trimmedEmail = customerEmail.trim();

    if (trimmedName.length < 2) {
      setFormFeedback({
        type: 'error',
        text: 'Customer name is required (at least 2 characters).',
      });
      return;
    }

    if (!trimmedEmail || !trimmedEmail.includes('@')) {
      setFormFeedback({
        type: 'error',
        text: 'A valid customer email address is required.',
      });
      return;
    }

    setGenerating(true);

    try {
      const res = await fetch('/api/admin/licenses', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          customerName: trimmedName,
          customerEmail: trimmedEmail,
          licenseType: 'Lifetime',
        }),
      });

      const rawText = await res.text();
      if (res.status === 401) {
        onUnauthorized?.();
        return;
      }

      let data: any = {};
      try {
        data = rawText ? JSON.parse(rawText) : {};
      } catch {
        throw new Error(`Unexpected response from server (HTTP ${res.status}).`);
      }

      if (!res.ok || !data.success) {
        throw new Error(data.error || `Failed to generate license (${res.status}).`);
      }

      const createdLicense: LicenseRecord = data.license;
      const generatedKey = String(data.generatedKey || '');

      setNewlyGeneratedKey({
        key: generatedKey,
        customerName: createdLicense.customerName,
        customerEmail: createdLicense.customerEmail,
        status: createdLicense.status,
      });
      setCopiedKey(false);

      if (generatedKey) {
        setKnownKeys((prev) => ({
          ...prev,
          [createdLicense.id]: generatedKey,
          [createdLicense.keyHash]: generatedKey,
        }));
      }

      // Reset form inputs
      setCustomerName('');
      setCustomerEmail('');

      setFormFeedback({
        type: 'success',
        text: data.message || `Lifetime license generated for ${createdLicense.customerName} (Unactivated).`,
      });

      await fetchLicenses();
      setSelectedLicenseId(createdLicense.id);
    } catch (err: unknown) {
      setFormFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to generate license.',
      });
    } finally {
      setGenerating(false);
    }
  };

  const handleCopyGeneratedKey = async () => {
    if (!newlyGeneratedKey?.key) return;
    try {
      await navigator.clipboard.writeText(newlyGeneratedKey.key);
      setCopiedKey(true);
      setTimeout(() => setCopiedKey(false), 3000);
    } catch {
      const textarea = document.createElement('textarea');
      textarea.value = newlyGeneratedKey.key;
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
      setCopiedKey(true);
      setTimeout(() => setCopiedKey(false), 3000);
    }
  };

  /**
   * Verifies that a candidate string is a complete unmasked license key (ZOYA-XXXX-XXXX-XXXX)
   * and never the masked placeholder ("ZOYA-XXXX-XXXX-XXXX" or "ZOYA-••••-••••-XXXX").
   */
  const isValidCompleteLicenseKey = (val: unknown): val is string => {
    if (typeof val !== 'string') return false;
    const trimmed = val.trim().toUpperCase();
    if (trimmed === 'ZOYA-XXXX-XXXX-XXXX' || trimmed.includes('•')) {
      return false;
    }
    return /^ZOYA-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(trimmed);
  };

  /**
   * Resolves the complete plaintext key for a license if already cached in memory.
   */
  const getFullKeyForLicense = (lic: LicenseRecord): string | null => {
    if (isValidCompleteLicenseKey(decryptedKeys[lic.id])) {
      return decryptedKeys[lic.id].trim().toUpperCase();
    }
    if (isValidCompleteLicenseKey((lic as any).licenseKey)) {
      return (lic as any).licenseKey.trim().toUpperCase();
    }
    if (isValidCompleteLicenseKey((lic as any).fullKey)) {
      return (lic as any).fullKey.trim().toUpperCase();
    }
    if (isValidCompleteLicenseKey(knownKeys[lic.id])) {
      return knownKeys[lic.id].trim().toUpperCase();
    }
    if (lic.keyHash && isValidCompleteLicenseKey(knownKeys[lic.keyHash])) {
      return knownKeys[lic.keyHash].trim().toUpperCase();
    }
    return null;
  };

  /**
   * Fetches the complete decrypted key from the authenticated admin backend endpoint.
   * Uses POST /api/admin/licenses/:id with { action: 'reveal' } for full compatibility
   * with both the Cloudflare Worker backend and the local server API handler.
   */
  const fetchDecryptedKey = async (lic: LicenseRecord): Promise<string | null> => {
    // 1. Return from in-memory cache if already available
    const existing = getFullKeyForLicense(lic);
    if (existing) {
      return existing;
    }

    setLoadingKeyIds((prev) => ({ ...prev, [lic.id]: true }));
    try {
      const res = await fetch(`/api/admin/licenses/${encodeURIComponent(lic.id)}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ action: 'reveal' }),
      });

      if (res.status === 401) {
        onUnauthorized?.();
        return null;
      }

      const rawText = await res.text();
      let data: any = null;
      try {
        data = rawText ? JSON.parse(rawText) : null;
      } catch {
        setActionFeedback({
          type: 'error',
          text: `Unable to decrypt license key: server returned an unexpected response (HTTP ${res.status}).`,
        });
        return null;
      }

      if (res.ok && data?.success && isValidCompleteLicenseKey(data.licenseKey)) {
        const decrypted = data.licenseKey.trim().toUpperCase();
        setDecryptedKeys((prev) => ({ ...prev, [lic.id]: decrypted }));
        return decrypted;
      }

      if (data?.code === 'KEY_NOT_RECOVERABLE') {
        setActionFeedback({
          type: 'error',
          text: 'Legacy license: generated prior to reversible encryption. The original key cannot be recovered.',
        });
      } else if (data?.error && typeof data.error === 'string') {
        setActionFeedback({
          type: 'error',
          text: data.error,
        });
      } else {
        setActionFeedback({
          type: 'error',
          text: `Failed to decrypt license key (HTTP ${res.status}).`,
        });
      }
    } catch (err: unknown) {
      setActionFeedback({
        type: 'error',
        text:
          err instanceof Error && err.message
            ? `Network error while requesting license key: ${err.message}`
            : 'Unable to reach the server to decrypt license key. Please check your network connection.',
      });
    } finally {
      setLoadingKeyIds((prev) => ({ ...prev, [lic.id]: false }));
    }
    return null;
  };

  /**
   * Writes text to the system clipboard and returns true only if the write succeeded.
   */
  const writeTextToClipboard = async (text: string): Promise<boolean> => {
    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      // Fall through to textarea execCommand fallback
    }

    try {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.focus();
      textarea.select();
      const copied = document.execCommand('copy');
      document.body.removeChild(textarea);
      return Boolean(copied);
    } catch {
      return false;
    }
  };

  /**
   * Toggles the revealed/masked state for a specific license key row.
   * Decrypts on demand if not already loaded in memory.
   */
  const handleToggleReveal = async (e: React.MouseEvent, lic: LicenseRecord) => {
    e.stopPropagation();
    setActionFeedback(null);

    const isCurrentlyRevealed = Boolean(revealedKeyIds[lic.id]);
    if (isCurrentlyRevealed) {
      setRevealedKeyIds((prev) => ({
        ...prev,
        [lic.id]: false,
      }));
      return;
    }

    let fullKey = getFullKeyForLicense(lic);
    if (!fullKey) {
      fullKey = await fetchDecryptedKey(lic);
    }

    if (fullKey && isValidCompleteLicenseKey(fullKey)) {
      setRevealedKeyIds((prev) => ({
        ...prev,
        [lic.id]: true,
      }));
    }
  };

  /**
   * Copies the complete original license key to clipboard.
   * - If the key has not yet been revealed, securely fetches it from the authenticated admin reveal endpoint.
   * - Copies ONLY after the server returns the valid decrypted full key (never copies "ZOYA-XXXX-XXXX-XXXX").
   * - Shows "Copied" confirmation ONLY after the clipboard contains the actual full key.
   */
  const handleCopyRowKey = async (e: React.MouseEvent, lic: LicenseRecord) => {
    e.stopPropagation();
    setActionFeedback(null);

    let fullKey = getFullKeyForLicense(lic);
    if (!fullKey) {
      fullKey = await fetchDecryptedKey(lic);
    }

    if (!fullKey || !isValidCompleteLicenseKey(fullKey)) {
      // Never copy the masked placeholder ("ZOYA-XXXX-XXXX-XXXX")
      return;
    }

    const copiedOk = await writeTextToClipboard(fullKey);
    if (!copiedOk) {
      setActionFeedback({
        type: 'error',
        text: 'Failed to copy license key to clipboard. Please reveal the key and copy it manually.',
      });
      return;
    }

    setCopiedRowId(lic.id);
    setTimeout(() => {
      setCopiedRowId((prev) => (prev === lic.id ? null : prev));
    }, 2500);
  };

  /**
   * Selects a license from the list and reveals its LICENSE RECORD DETAILS card below the list.
   */
  const handleSelectLicense = (licenseId: string) => {
    setSelectedLicenseId(licenseId);
    setActionFeedback(null);
    closeActionConfirmDialog();
  };

  /**
   * Closes/hides the LICENSE RECORD DETAILS card and clears the current license selection.
   */
  const handleCloseLicenseDetails = () => {
    setSelectedLicenseId(null);
    setActionFeedback(null);
    closeActionConfirmDialog();
  };

  /**
   * Opens the confirmation popup dialog for one of the three administrative actions:
   * - 'rebind' ("Unbind / Rebind")
   * - 'restore_device' ("Restore Owner Device (Realme P1 5G)")
   * - 'revoke' ("Revoke License")
   * Never executes any API mutation until the administrator explicitly clicks Confirm.
   */
  const openActionConfirmDialog = (action: AdminLicenseConfirmAction, lic: LicenseRecord) => {
    if (submittingAction || actionInFlightRef.current) return;
    if (action === 'delete' && lic.status !== 'revoked') return;
    setActionFeedback(null);
    setDirectoryFeedback(null);
    setConfirmReason('');
    setConfirmDialog({ action, license: lic });
  };

  /**
   * Cancels and closes the confirmation popup dialog without executing any mutation or API call.
   */
  const closeActionConfirmDialog = () => {
    if (submittingAction || actionInFlightRef.current) return;
    setConfirmDialog(null);
    setConfirmReason('');
  };

  /**
   * Executes the confirmed administrative license mutation after the admin clicks Confirm in the popup.
   * Uses both `actionInFlightRef` and `submittingAction` state to prevent duplicate submissions.
   */
  const handleExecuteConfirmedAction = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!confirmDialog || submittingAction || actionInFlightRef.current) return;

    const { action, license } = confirmDialog;
    const trimmedReason = confirmReason.trim();

    if (action === 'delete') {
      if (license.status !== 'revoked') {
        setConfirmDialog(null);
        setConfirmReason('');
        return;
      }

      actionInFlightRef.current = true;
      setSubmittingAction(true);
      setActionFeedback(null);
      setDirectoryFeedback(null);

      try {
        const res = await fetch(`/api/admin/licenses/${encodeURIComponent(license.id)}`, {
          method: 'DELETE',
          credentials: 'same-origin',
          headers: {
            Authorization: `Bearer ${token}`,
          },
        });

        const rawText = await res.text();
        if (res.status === 401) {
          setConfirmDialog(null);
          setConfirmReason('');
          onUnauthorized?.();
          return;
        }

        let data: any = {};
        try {
          data = rawText ? JSON.parse(rawText) : {};
        } catch {
          throw new Error(`Unexpected response from server (HTTP ${res.status}).`);
        }

        if (!res.ok || !data.success) {
          throw new Error(data.error || `Failed to delete revoked license (${res.status}).`);
        }

        setLicenses((prev) => prev.filter((item) => item.id !== license.id));
        setSelectedLicenseId((prevId) => (prevId === license.id ? null : prevId));
        setRevealedKeyIds((prev) => {
          const next = { ...prev };
          delete next[license.id];
          return next;
        });
        setDecryptedKeys((prev) => {
          const next = { ...prev };
          delete next[license.id];
          return next;
        });
        setKnownKeys((prev) => {
          const next = { ...prev };
          delete next[license.id];
          return next;
        });

        setConfirmDialog(null);
        setConfirmReason('');
        setDirectoryFeedback({
          type: 'success',
          text:
            data.message ||
            `Revoked license ${license.maskedKey} deleted from License Management and the customer dashboard.`,
        });
        await fetchLicenses();
      } catch (err: unknown) {
        setConfirmDialog(null);
        setConfirmReason('');
        setDirectoryFeedback({
          type: 'error',
          text:
            err instanceof Error ? err.message : 'Failed to delete revoked license.',
        });
      } finally {
        actionInFlightRef.current = false;
        setSubmittingAction(false);
      }
      return;
    }

    let payload: Record<string, unknown>;
    if (action === 'rebind') {
      payload = {
        action: 'rebind',
        reason: trimmedReason.length >= 3 ? trimmedReason : 'Administrative device unbind / rebind',
      };
    } else if (action === 'restore_device') {
      const recordedDeviceId =
        typeof license.lastUnboundDeviceId === 'string' ? license.lastUnboundDeviceId.trim() : '';
      if (!recordedDeviceId) {
        setActionFeedback({
          type: 'error',
          text: 'Cannot restore device binding: license does not have a recorded lastUnboundDeviceId.',
        });
        setConfirmDialog(null);
        return;
      }
      payload = {
        action: 'restore_device',
        deviceId: recordedDeviceId,
        expectedDeviceModel: CANONICAL_OWNER_DEVICE_MODEL,
        reason:
          trimmedReason.length >= 3
            ? trimmedReason
            : 'Restored verified owner Realme P1 5G device binding',
      };
    } else if (action === 'replace_key') {
      payload = {
        action: 'replace_key',
        confirm: true,
        reason: trimmedReason.length >= 3 ? trimmedReason : 'Admin replaced unrecoverable license key',
      };
    } else {
      payload = {
        action: 'revoke',
        reason: trimmedReason.length >= 3 ? trimmedReason : 'Revoked by administrator',
      };
    }

    actionInFlightRef.current = true;
    setSubmittingAction(true);
    setActionFeedback(null);

    try {
      const res = await fetch(`/api/admin/licenses/${encodeURIComponent(license.id)}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
      });

      const rawText = await res.text();
      if (res.status === 401) {
        setConfirmDialog(null);
        setConfirmReason('');
        onUnauthorized?.();
        return;
      }

      let data: any = {};
      try {
        data = rawText ? JSON.parse(rawText) : {};
      } catch {
        throw new Error(`Unexpected response from server (HTTP ${res.status}).`);
      }

      if (!res.ok || !data.success) {
        throw new Error(
          data.error ||
            (action === 'rebind'
              ? `Failed to unbind/rebind device (${res.status}).`
              : action === 'restore_device'
                ? `Failed to restore owner device binding (${res.status}).`
                : action === 'replace_key'
                  ? `Failed to replace license key (${res.status}).`
                  : `Failed to revoke license (${res.status}).`)
        );
      }

      if (data.license && typeof data.license === 'object' && data.license.id) {
        setLicenses((prev) =>
          prev.map((item) => (item.id === data.license.id ? (data.license as LicenseRecord) : item))
        );
      }

      if (data.generatedKey && typeof data.generatedKey === 'string') {
        const generatedKey = data.generatedKey.trim();
        setKnownKeys((prev) => ({
          ...prev,
          [license.id]: generatedKey,
        }));
        setNewlyGeneratedKey({
          key: generatedKey,
          customerName: license.customerName,
          customerEmail: license.customerEmail,
          status: data.license?.status || license.status,
        });
      }

      setConfirmDialog(null);
      setConfirmReason('');
      setActionFeedback({
        type: 'success',
        text:
          data.message ||
          (action === 'rebind'
            ? 'Device unbound. License is now unactivated and ready for a new phone.'
            : action === 'restore_device'
              ? 'Verified owner device binding restored to Realme P1 5G.'
              : action === 'replace_key'
                ? 'License key replaced successfully. New key is active and ready for use.'
                : 'License has been permanently revoked.'),
      });
      await fetchLicenses();
    } catch (err: unknown) {
      setConfirmDialog(null);
      setConfirmReason('');
      setActionFeedback({
        type: 'error',
        text:
          err instanceof Error
            ? err.message
            : action === 'rebind'
              ? 'Failed to unbind/rebind device.'
              : action === 'restore_device'
                ? 'Failed to restore owner device binding.'
                : action === 'replace_key'
                  ? 'Failed to replace license key.'
                  : 'Failed to revoke license.',
      });
    } finally {
      actionInFlightRef.current = false;
      setSubmittingAction(false);
    }
  };

  const renderStatusBadge = (status: LicenseStatus) => {
    if (status === 'active') {
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-[11px] font-semibold">
          <CheckCircle2 className="w-3 h-3" />
          <span>Active</span>
        </span>
      );
    }
    if (status === 'unactivated') {
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md bg-amber-500/15 border border-amber-500/40 text-amber-300 text-[11px] font-semibold">
          <Clock className="w-3 h-3" />
          <span>Unactivated</span>
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md bg-red-500/15 border border-red-500/40 text-red-300 text-[11px] font-semibold">
        <Ban className="w-3 h-3" />
        <span>Revoked</span>
      </span>
    );
  };

  const renderPaymentReviewBadge = (lic: LicenseRecord) => {
    if (lic.paymentReviewRequired !== true) return null;
    return (
      <span
        data-testid={`payment-review-badge-${lic.id}`}
        title={
          lic.paymentReviewReason
            ? `Payment Review Required: ${lic.paymentReviewReason}`
            : 'Payment Review Required'
        }
        className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md bg-amber-500/20 border border-amber-400/50 text-amber-200 text-[11px] font-semibold"
      >
        <ShieldAlert className="w-3 h-3 text-amber-300 shrink-0" />
        <span>Payment Review Required</span>
      </span>
    );
  };

  const formatTimestamp = (iso: string | null | undefined, fallback = 'Not available') => {
    if (!iso) return fallback;
    try {
      const d = new Date(iso);
      if (isNaN(d.getTime())) return fallback;
      return d.toLocaleString('en-US', {
        year: 'numeric',
        month: 'short',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      return fallback;
    }
  };

  return (
    <div className="space-y-6 text-left">
      {/* SECTION HEADING: LICENSE MANAGEMENT */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-slate-800/80 pb-3">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-xl bg-teal-950 border border-teal-500/40 text-teal-300 flex items-center justify-center shrink-0">
            <Key className="w-4 h-4" />
          </div>
          <div>
            <h3
              id="license-management-section-heading"
              data-testid="license-management-heading"
              className="text-base sm:text-lg font-bold text-white tracking-tight"
            >
              License Management
            </h3>
            <p className="text-xs text-slate-400">
              One-phone lifetime license directory, device bindings, and administrative controls
            </p>
          </div>
        </div>
      </div>

      {/* ERROR BANNER: FIRESTORE OUTAGE / UNAVAILABLE */}
      {fetchError && (
        <div
          role="alert"
          className="p-4 sm:p-5 rounded-2xl bg-red-950/60 border-2 border-red-500/50 text-red-200 space-y-2"
        >
          <div className="flex items-center gap-2 font-bold text-sm sm:text-base text-red-300">
            <AlertCircle className="w-5 h-5 text-red-400 shrink-0" />
            <span>Persistent License Storage (Cloud Firestore) Notice</span>
          </div>
          <p className="text-xs leading-relaxed text-red-200">
            {fetchError}
          </p>
          <p className="text-[11px] text-red-300/80">
            Note: License records and activation stats are maintained exclusively in Cloud Firestore (zoya-updates, Delhi).
            When storage is unavailable, operations fail safely without fabricating empty records.
          </p>
        </div>
      )}

      {/* A. LICENSE OVERVIEW METRICS (Shown only when stats are available) */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 sm:gap-4">
        <div className="p-3 sm:p-4 rounded-xl bg-[#071319] border border-slate-800 min-w-0">
          <div className="flex items-center justify-between text-xs text-slate-400 mb-1">
            <span>Total Licenses</span>
            <Key className="w-4 h-4 text-teal-400 shrink-0" />
          </div>
          <div className="text-xl sm:text-3xl font-bold text-white font-mono tabular-nums">
            {stats ? stats.total : '—'}
          </div>
          <div className="text-[11px] text-slate-500 mt-1">
            Lifetime keys issued
          </div>
        </div>

        <div className="p-3 sm:p-4 rounded-xl bg-[#071319] border border-emerald-500/30 min-w-0">
          <div className="flex items-center justify-between text-xs text-emerald-300 mb-1">
            <span>Activated</span>
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
          </div>
          <div className="text-xl sm:text-3xl font-bold text-emerald-300 font-mono tabular-nums">
            {stats ? stats.activated : '—'}
          </div>
          <div className="text-[11px] text-slate-400 mt-1">
            Bound to customer phones
          </div>
        </div>

        <div className="p-3 sm:p-4 rounded-xl bg-[#071319] border border-amber-500/30 min-w-0">
          <div className="flex items-center justify-between text-xs text-amber-300 mb-1">
            <span>Unactivated</span>
            <Clock className="w-4 h-4 text-amber-400 shrink-0" />
          </div>
          <div className="text-xl sm:text-3xl font-bold text-amber-300 font-mono tabular-nums">
            {stats ? stats.unactivated : '—'}
          </div>
          <div className="text-[11px] text-slate-400 mt-1">
            Ready for phone activation
          </div>
        </div>

        <div className="p-3 sm:p-4 rounded-xl bg-[#071319] border border-red-500/30 min-w-0">
          <div className="flex items-center justify-between text-xs text-red-300 mb-1">
            <span>Revoked</span>
            <Ban className="w-4 h-4 text-red-400 shrink-0" />
          </div>
          <div className="text-xl sm:text-3xl font-bold text-red-300 font-mono tabular-nums">
            {stats ? stats.revoked : '—'}
          </div>
          <div className="text-[11px] text-slate-400 mt-1">
            Permanently deactivated
          </div>
        </div>
      </div>

      {/* ONE-TIME GENERATED KEY REVEAL BANNER */}
      {newlyGeneratedKey && (
        <div
          role="region"
          aria-label="Newly generated license key"
          className="p-5 sm:p-6 rounded-2xl bg-gradient-to-br from-teal-950/90 via-[#071921] to-slate-950 border-2 border-teal-400/70 shadow-[0_12px_40px_rgba(20,184,166,0.18)] space-y-4"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-xl bg-teal-500/20 border border-teal-400/50 text-teal-300 flex items-center justify-center shrink-0">
                <Lock className="w-4 h-4" />
              </div>
              <div>
                <h4 className="text-sm sm:text-base font-bold text-white">
                  One-Time License Key Display — Copy &amp; Share With Customer
                </h4>
                <p className="text-xs text-teal-200/90">
                  Issued for <strong>{newlyGeneratedKey.customerName}</strong> ({newlyGeneratedKey.customerEmail}) · Initial Status: <strong>Unactivated</strong>
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setNewlyGeneratedKey(null)}
              className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800/70 transition-colors cursor-pointer"
              title="Dismiss one-time key display"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3 p-3.5 rounded-xl bg-[#03090c] border border-teal-500/40">
            <code
              data-testid="generated-license-key"
              className="flex-1 font-mono text-base sm:text-xl font-bold tracking-wider text-teal-300 select-all break-all text-center sm:text-left"
            >
              {newlyGeneratedKey.key}
            </code>
            <button
              type="button"
              onClick={handleCopyGeneratedKey}
              className="inline-flex items-center justify-center gap-2 px-4 py-2.5 min-h-[42px] rounded-xl font-bold text-xs sm:text-sm text-slate-950 bg-teal-400 hover:bg-teal-300 transition-colors cursor-pointer shrink-0"
            >
              {copiedKey ? (
                <>
                  <Check className="w-4 h-4" />
                  <span>Copied to Clipboard</span>
                </>
              ) : (
                <>
                  <Copy className="w-4 h-4" />
                  <span>Copy Key</span>
                </>
              )}
            </button>
          </div>

          <div className="flex items-start gap-2 text-[11px] text-amber-200/90 bg-amber-950/40 border border-amber-500/30 rounded-xl p-3">
            <ShieldAlert className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
            <span>
              <strong>One-Phone Lifetime Activation:</strong> This key is currently <strong>Unactivated</strong>.
              Upon first entry in the Zoya Android app, it will permanently bind to that customer&apos;s phone.
              Subsequent validation from any other phone will be rejected automatically.
            </span>
          </div>
        </div>
      )}

      {/* B. GENERATE LIFETIME LICENSE FORM */}
      <section
        aria-labelledby="generate-license-heading"
        className="p-4 sm:p-6 rounded-2xl bg-[#071319] border border-teal-500/30 space-y-4"
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-slate-800 pb-3">
          <div className="flex items-center gap-2.5">
            <div className="w-7 h-7 rounded-lg bg-teal-950 border border-teal-500/40 text-teal-300 flex items-center justify-center shrink-0">
              <Plus className="w-4 h-4" />
            </div>
            <div>
              <h4 id="generate-license-heading" className="text-sm sm:text-base font-bold text-white">
                Generate Lifetime License Key
              </h4>
              <p className="text-[11px] text-slate-400">
                Creates a unique <code className="text-teal-300 font-mono">ZOYA-XXXX-XXXX-XXXX</code> lifetime key ready for phone activation
              </p>
            </div>
          </div>

          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-900 border border-slate-800 text-[11px] font-mono text-teal-300">
            <ShieldCheck className="w-3.5 h-3.5 text-teal-400" />
            <span>Tier: Lifetime (1 Phone)</span>
          </span>
        </div>

        {formFeedback && (
          <div
            role="status"
            className={`p-3.5 rounded-xl text-xs flex items-start gap-2.5 ${
              formFeedback.type === 'success'
                ? 'bg-teal-950/40 border border-teal-500/40 text-teal-200'
                : 'bg-red-950/40 border border-red-500/40 text-red-200'
            }`}
          >
            {formFeedback.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 text-teal-400 shrink-0 mt-0.5" />
            ) : (
              <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
            )}
            <span>{formFeedback.text}</span>
          </div>
        )}

        <form onSubmit={handleGenerateLicense} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            <div>
              <label htmlFor="lic-customer-name" className="block text-xs font-medium text-slate-300 mb-1.5">
                Customer Name <span className="text-teal-400">*</span>
              </label>
              <input
                id="lic-customer-name"
                type="text"
                required
                maxLength={120}
                value={customerName}
                onChange={(e) => setCustomerName(e.target.value)}
                placeholder="e.g., Aarav Sharma"
                className="w-full px-3.5 py-2.5 bg-slate-900 border border-slate-700 rounded-xl text-xs sm:text-sm text-white placeholder-slate-500 focus-visible:outline-teal-400"
              />
            </div>

            <div>
              <label htmlFor="lic-customer-email" className="block text-xs font-medium text-slate-300 mb-1.5">
                Customer Email <span className="text-teal-400">*</span>
              </label>
              <input
                id="lic-customer-email"
                type="email"
                required
                maxLength={160}
                value={customerEmail}
                onChange={(e) => setCustomerEmail(e.target.value)}
                placeholder="customer@example.com"
                className="w-full px-3.5 py-2.5 bg-slate-900 border border-slate-700 rounded-xl text-xs sm:text-sm text-white placeholder-slate-500 focus-visible:outline-teal-400"
              />
            </div>

            <div>
              <label htmlFor="lic-type-select" className="block text-xs font-medium text-slate-300 mb-1.5">
                License Tier
              </label>
              <input
                id="lic-type-select"
                type="text"
                readOnly
                value="Lifetime"
                className="w-full px-3.5 py-2.5 bg-slate-950 border border-slate-800 rounded-xl text-xs sm:text-sm font-mono font-semibold text-teal-300 cursor-not-allowed"
              />
            </div>
          </div>

          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1">
            <p className="text-[11px] text-slate-400">
              Keys are generated unactivated. Device binding happens automatically upon first activation.
            </p>
            <button
              type="submit"
              disabled={generating}
              className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-6 py-3 min-h-[44px] rounded-xl font-bold text-xs sm:text-sm text-slate-950 bg-gradient-to-r from-teal-400 to-cyan-400 hover:from-teal-300 hover:to-cyan-300 transition-all shadow-md cursor-pointer disabled:opacity-50 shrink-0"
            >
              {generating ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Generating Key...</span>
                </>
              ) : (
                <>
                  <Key className="w-4 h-4" />
                  <span>Generate Lifetime Key</span>
                </>
              )}
            </button>
          </div>
        </form>
      </section>

      {/* C. LICENSE DIRECTORY & ON-DEMAND DETAILS VIEW */}
      <div className="space-y-6">
        {/* License Directory: Search, Status Filter, and License List */}
        <div className="space-y-4">
          <div className="p-4 rounded-2xl bg-[#071319] border border-slate-800 space-y-3">
            <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
              <div className="relative flex-1">
                <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search by customer name, email, key, or device..."
                  className="w-full pl-9 pr-3.5 py-2 min-h-[44px] sm:min-h-[38px] bg-slate-900 border border-slate-700 rounded-xl text-xs text-white placeholder-slate-500 focus-visible:outline-teal-400"
                />
              </div>
              <button
                type="button"
                onClick={fetchLicenses}
                className="inline-flex items-center justify-center gap-1.5 px-3 py-2 min-h-[44px] sm:min-h-[38px] rounded-xl bg-slate-900 hover:bg-slate-800 border border-slate-700 text-xs text-teal-300 font-semibold cursor-pointer shrink-0"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
                <span>Refresh</span>
              </button>
            </div>

            {/* Status Filter Buttons */}
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  { id: 'all', label: `All (${stats ? stats.total : licenses.length})` },
                  { id: 'active', label: `Active (${stats ? stats.activated : licenses.filter(l => l.status === 'active').length})` },
                  { id: 'unactivated', label: `Unactivated (${stats ? stats.unactivated : licenses.filter(l => l.status === 'unactivated').length})` },
                  { id: 'revoked', label: `Revoked (${stats ? stats.revoked : licenses.filter(l => l.status === 'revoked').length})` },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setStatusFilter(tab.id)}
                  className={`px-3 py-1.5 min-h-[40px] sm:min-h-[34px] rounded-lg text-xs font-semibold transition-colors cursor-pointer ${
                    statusFilter === tab.id
                      ? 'bg-teal-500/20 text-teal-300 border border-teal-500/40'
                      : 'text-slate-400 hover:text-white bg-slate-900/60 border border-transparent'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>

          {directoryFeedback && (
            <div
              role={directoryFeedback.type === 'error' ? 'alert' : 'status'}
              className={`p-3.5 rounded-xl text-xs flex items-start justify-between gap-2.5 ${
                directoryFeedback.type === 'success'
                  ? 'bg-teal-950/40 border border-teal-500/40 text-teal-200'
                  : 'bg-red-950/40 border border-red-500/40 text-red-200'
              }`}
            >
              <div className="flex items-start gap-2 min-w-0">
                {directoryFeedback.type === 'success' ? (
                  <CheckCircle2 className="w-4 h-4 text-teal-400 shrink-0 mt-0.5" />
                ) : (
                  <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                )}
                <span>{directoryFeedback.text}</span>
              </div>
              <button
                type="button"
                onClick={() => setDirectoryFeedback(null)}
                aria-label="Dismiss notification"
                className="p-0.5 rounded text-slate-400 hover:text-white cursor-pointer shrink-0"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {loading ? (
            <div className="p-8 rounded-2xl bg-[#071319] border border-slate-800 flex items-center justify-center gap-2.5 text-xs text-slate-400">
              <Loader2 className="w-4 h-4 animate-spin text-teal-400" />
              <span>Loading persistent license records...</span>
            </div>
          ) : filteredLicenses.length === 0 ? (
            <div className="p-8 rounded-2xl bg-[#071319] border border-slate-800 text-center space-y-2">
              <Key className="w-6 h-6 text-slate-500 mx-auto" />
              <p className="text-xs sm:text-sm font-semibold text-slate-300">
                No matching license records found
              </p>
              <p className="text-xs text-slate-500">
                {licenses.length === 0
                  ? 'Use the "Generate Lifetime License Key" form above to create the first customer license.'
                  : 'Try clearing your search query or switching the status filter.'}
              </p>
            </div>
          ) : (
            <div className="space-y-2.5">
              {filteredLicenses.map((lic) => {
                const isSelected = lic.id === selectedLicense?.id;
                return (
                  <div
                    key={lic.id}
                    data-testid={`license-list-card-${lic.id}`}
                    onClick={() => handleSelectLicense(lic.id)}
                    className={`p-4 rounded-xl border transition-all cursor-pointer ${
                      isSelected
                        ? 'bg-[#0b1f29] border-teal-400/60 shadow-[0_0_0_1px_rgba(45,212,191,0.2)]'
                        : 'bg-[#071319] border-slate-800 hover:border-slate-700'
                    }`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="space-y-1 min-w-0">
                        {(() => {
                          const fullKey = getFullKeyForLicense(lic);
                          const isRevealed = Boolean(revealedKeyIds[lic.id]);
                          const displayedKey = isRevealed && fullKey ? fullKey : 'ZOYA-XXXX-XXXX-XXXX';
                          return (
                            <div className="flex flex-wrap items-center gap-2">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <code className="font-mono text-xs sm:text-sm font-bold text-teal-300 tracking-wider break-all">
                                  {displayedKey}
                                </code>

                                {/* Eye Icon: reveals complete existing license key or hides it */}
                                <button
                                  type="button"
                                  onClick={(e) => handleToggleReveal(e, lic)}
                                  disabled={Boolean(loadingKeyIds[lic.id])}
                                  aria-label={isRevealed ? 'Hide license key' : 'Reveal license key'}
                                  title={
                                    loadingKeyIds[lic.id]
                                      ? 'Decrypting license key...'
                                      : isRevealed
                                        ? 'Hide license key'
                                        : 'Reveal complete license key'
                                  }
                                  className={`p-1.5 min-h-[38px] min-w-[38px] sm:min-h-[28px] sm:min-w-[28px] inline-flex items-center justify-center rounded-md transition-colors cursor-pointer shrink-0 disabled:opacity-60 ${
                                    isRevealed
                                      ? 'text-teal-300 bg-teal-500/20 hover:bg-teal-500/30'
                                      : 'text-slate-400 hover:text-teal-300 hover:bg-slate-800/60'
                                  }`}
                                >
                                  {loadingKeyIds[lic.id] ? (
                                    <Loader2 className="w-3.5 h-3.5 animate-spin text-teal-300" />
                                  ) : isRevealed ? (
                                    <EyeOff className="w-3.5 h-3.5" />
                                  ) : (
                                    <Eye className="w-3.5 h-3.5" />
                                  )}
                                </button>

                                {/* Copy Icon: copies complete existing license key with Copied confirmation */}
                                <button
                                  type="button"
                                  onClick={(e) => handleCopyRowKey(e, lic)}
                                  disabled={Boolean(loadingKeyIds[lic.id])}
                                  aria-label="Copy license key"
                                  title={
                                    loadingKeyIds[lic.id]
                                      ? 'Decrypting and copying...'
                                      : 'Copy license key to clipboard'
                                  }
                                  className="p-1.5 min-h-[38px] min-w-[38px] sm:min-h-[28px] sm:min-w-[28px] inline-flex items-center justify-center rounded-md text-slate-400 hover:text-teal-300 hover:bg-slate-800/60 transition-colors cursor-pointer shrink-0 disabled:opacity-60"
                                >
                                  {copiedRowId === lic.id ? (
                                    <Check className="w-3.5 h-3.5 text-teal-400" />
                                  ) : (
                                    <Copy className="w-3.5 h-3.5" />
                                  )}
                                </button>

                                {copiedRowId === lic.id && (
                                  <span className="text-[10px] font-semibold text-teal-300 animate-fade-in shrink-0">
                                    Copied
                                  </span>
                                )}
                              </div>
                              {renderStatusBadge(lic.status)}
                              {renderPaymentReviewBadge(lic)}
                            </div>
                          );
                        })()}
                        <div className="text-xs font-semibold text-white truncate">
                          {lic.customerName}{' '}
                          <span className="font-normal text-slate-400">&lt;{lic.customerEmail}&gt;</span>
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5 text-slate-400 text-[11px] font-mono shrink-0">
                        <span>{formatTimestamp(lic.createdAt)}</span>
                        {lic.status === 'revoked' && (
                          <button
                            type="button"
                            data-testid={`delete-revoked-license-button-${lic.id}`}
                            disabled={submittingAction}
                            onClick={(e) => {
                              e.stopPropagation();
                              openActionConfirmDialog('delete', lic);
                            }}
                            aria-label="Delete revoked license"
                            title="Delete revoked license"
                            className="p-1.5 min-h-[36px] min-w-[36px] sm:min-h-[28px] sm:min-w-[28px] inline-flex items-center justify-center rounded-md text-red-400 hover:text-red-300 hover:bg-red-500/15 transition-colors cursor-pointer shrink-0 disabled:opacity-50"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                        <ChevronRight className="w-4 h-4 text-slate-500" />
                      </div>
                    </div>

                    <div className="mt-2.5 pt-2.5 border-t border-slate-800/80 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                        <span>Tier: {lic.licenseType}</span>
                        <span>·</span>
                        <span>
                          {lic.linkedDevice ? (
                            <span className="text-emerald-300/90 font-mono">
                              Bound: {lic.linkedDevice.deviceModel}
                            </span>
                          ) : lic.lastUnboundDeviceId ? (
                            <span className="text-amber-300/90 font-mono">
                              Unbound ({lic.unbindCount || 1}x)
                            </span>
                          ) : (
                            <span className="text-amber-300/80">
                              Not yet activated
                            </span>
                          )}
                        </span>
                      </div>
                      <button
                        type="button"
                        data-testid={`inspect-details-button-${lic.id}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleSelectLicense(lic.id);
                        }}
                        className="text-teal-400/90 hover:text-teal-300 inline-flex items-center gap-1 font-medium cursor-pointer py-1 min-h-[36px] sm:min-h-0"
                      >
                        <Eye className="w-3 h-3" />
                        <span>Inspect Details</span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Selected License Details Card — Hidden by default; shown below the list ONLY when a license is selected */}
        {selectedLicense && (
          <div
            data-testid="license-record-details-card"
            className="p-4 sm:p-6 rounded-2xl bg-[#071319] border border-teal-500/30 space-y-4 animate-fade-in min-w-0"
          >
            <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-800 pb-3">
              <div className="min-w-0">
                <span className="text-[10px] font-mono uppercase tracking-wider text-slate-400 block mb-1">
                  License Record Details
                </span>
                {(() => {
                  const fullKey = getFullKeyForLicense(selectedLicense);
                  const isRevealed = Boolean(revealedKeyIds[selectedLicense.id]);
                  const displayedKey = isRevealed && fullKey ? fullKey : 'ZOYA-XXXX-XXXX-XXXX';
                  return (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <code className="font-mono text-sm sm:text-base font-bold text-teal-300 tracking-wider break-all">
                        {displayedKey}
                      </code>

                      {/* Eye Icon */}
                      <button
                        type="button"
                        onClick={(e) => handleToggleReveal(e, selectedLicense)}
                        disabled={Boolean(loadingKeyIds[selectedLicense.id])}
                        aria-label={isRevealed ? 'Hide license key' : 'Reveal license key'}
                        title={
                          loadingKeyIds[selectedLicense.id]
                            ? 'Decrypting license key...'
                            : isRevealed
                              ? 'Hide license key'
                              : 'Reveal complete license key'
                        }
                        className={`p-1.5 min-h-[40px] min-w-[40px] sm:min-h-[32px] sm:min-w-[32px] inline-flex items-center justify-center rounded-md transition-colors cursor-pointer shrink-0 disabled:opacity-60 ${
                          isRevealed
                            ? 'text-teal-300 bg-teal-500/20 hover:bg-teal-500/30'
                            : 'text-slate-400 hover:text-teal-300 hover:bg-slate-800/60'
                        }`}
                      >
                        {loadingKeyIds[selectedLicense.id] ? (
                          <Loader2 className="w-4 h-4 animate-spin text-teal-300" />
                        ) : isRevealed ? (
                          <EyeOff className="w-4 h-4" />
                        ) : (
                          <Eye className="w-4 h-4" />
                        )}
                      </button>

                      {/* Copy Icon */}
                      <button
                        type="button"
                        onClick={(e) => handleCopyRowKey(e, selectedLicense)}
                        disabled={Boolean(loadingKeyIds[selectedLicense.id])}
                        aria-label="Copy license key"
                        title={
                          loadingKeyIds[selectedLicense.id]
                            ? 'Decrypting and copying...'
                            : 'Copy license key to clipboard'
                        }
                        className="p-1.5 min-h-[40px] min-w-[40px] sm:min-h-[32px] sm:min-w-[32px] inline-flex items-center justify-center rounded-md text-slate-400 hover:text-teal-300 hover:bg-slate-800/60 transition-colors cursor-pointer shrink-0 disabled:opacity-60"
                      >
                        {copiedRowId === selectedLicense.id ? (
                          <Check className="w-4 h-4 text-teal-400" />
                        ) : (
                          <Copy className="w-4 h-4" />
                        )}
                      </button>

                      {copiedRowId === selectedLicense.id && (
                        <span className="text-[11px] font-semibold text-teal-300 animate-fade-in shrink-0">
                          Copied
                        </span>
                      )}
                    </div>
                  );
                })()}
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                {renderStatusBadge(selectedLicense.status)}
                {renderPaymentReviewBadge(selectedLicense)}
                <button
                  type="button"
                  onClick={handleCloseLicenseDetails}
                  data-testid="close-license-details-button"
                  aria-label="Close license details"
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[44px] sm:min-h-[34px] rounded-lg text-xs font-semibold text-slate-300 hover:text-white bg-slate-900 hover:bg-slate-800 border border-slate-700/80 transition-colors cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                  <span>Close Details</span>
                </button>
              </div>
            </div>

            {actionFeedback && (
              <div
                role="status"
                className={`p-3 rounded-xl text-xs flex items-start gap-2 ${
                  actionFeedback.type === 'success'
                    ? 'bg-teal-950/40 border border-teal-500/40 text-teal-200'
                    : 'bg-red-950/40 border border-red-500/40 text-red-200'
                }`}
              >
                {actionFeedback.type === 'success' ? (
                  <CheckCircle2 className="w-4 h-4 text-teal-400 shrink-0 mt-0.5" />
                ) : (
                  <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                )}
                <span>{actionFeedback.text}</span>
              </div>
            )}

            {selectedLicense.paymentReviewRequired === true && (
              <div
                role="alert"
                data-testid="payment-review-details-banner"
                className="p-3.5 rounded-xl bg-amber-950/35 border border-amber-400/45 text-amber-100 space-y-1.5 text-xs"
              >
                <div className="flex items-center gap-2 font-semibold text-amber-200">
                  <ShieldAlert className="w-4 h-4 text-amber-300 shrink-0" />
                  <span>Payment Review Required</span>
                </div>
                <div className="text-[11px] text-amber-100/95 leading-relaxed space-y-1">
                  <div>
                    <strong className="text-amber-200">Reason:</strong>{' '}
                    <span data-testid="payment-review-reason">
                      {selectedLicense.paymentReviewReason ||
                        'Refund or dispute event recorded for manual review.'}
                    </span>
                  </div>
                  <div className="font-mono text-[10px] text-amber-200/85">
                    <strong>Flagged At:</strong>{' '}
                    <span data-testid="payment-review-at">
                      {formatTimestamp(selectedLicense.paymentReviewAt, 'Not recorded')}
                    </span>
                  </div>
                </div>
                <p className="text-[10px] text-amber-200/75 leading-relaxed pt-0.5">
                  This license is not automatically revoked. Inspect Audit History and Cashfree
                  Dashboard before taking administrative action.
                </p>
              </div>
            )}

            {/* Primary Metadata Grid */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5 text-xs">
              <div className="p-2.5 rounded-xl bg-[#050d12] border border-slate-800/90">
                <span className="block text-[10px] uppercase tracking-wider text-slate-400 mb-0.5">
                  Customer Name
                </span>
                <strong className="text-white break-words">{selectedLicense.customerName}</strong>
              </div>

              <div className="p-2.5 rounded-xl bg-[#050d12] border border-slate-800/90">
                <span className="block text-[10px] uppercase tracking-wider text-slate-400 mb-0.5">
                  Customer Email
                </span>
                <strong className="text-slate-200 font-mono text-[11px] break-all">
                  {selectedLicense.customerEmail}
                </strong>
              </div>

              <div className="p-2.5 rounded-xl bg-[#050d12] border border-slate-800/90">
                <span className="block text-[10px] uppercase tracking-wider text-slate-400 mb-0.5">
                  License Tier
                </span>
                <strong className="text-teal-300 font-mono">{selectedLicense.licenseType}</strong>
              </div>

              <div className="p-2.5 rounded-xl bg-[#050d12] border border-slate-800/90">
                <span className="block text-[10px] uppercase tracking-wider text-slate-400 mb-0.5">
                  Creation Date
                </span>
                <strong className="text-white font-mono text-[11px] tabular-nums">
                  {formatTimestamp(selectedLicense.createdAt)}
                </strong>
              </div>

              <div className="p-2.5 rounded-xl bg-[#050d12] border border-slate-800/90">
                <span className="block text-[10px] uppercase tracking-wider text-slate-400 mb-0.5">
                  Activation Date
                </span>
                <strong className="text-slate-200 font-mono text-[11px] tabular-nums">
                  {formatTimestamp(selectedLicense.activatedAt, 'Not activated yet')}
                </strong>
              </div>

              <div className="p-2.5 rounded-xl bg-[#050d12] border border-slate-800/90">
                <span className="block text-[10px] uppercase tracking-wider text-slate-400 mb-0.5">
                  Last Seen Active
                </span>
                <strong className="text-slate-200 font-mono text-[11px] tabular-nums">
                  {formatTimestamp(selectedLicense.lastSeenAt, 'Not available')}
                </strong>
              </div>
            </div>

            {/* Bound Android Phone Status Card */}
            <div className="p-3.5 rounded-xl bg-[#050d12] border border-slate-800 space-y-2 text-xs">
              <div className="flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-slate-300">
                  <Smartphone className="w-3.5 h-3.5 text-teal-400" />
                  <span>Bound Android Phone (1-Phone Lifetime)</span>
                </span>
                <span className="font-mono text-[11px] text-slate-400 tabular-nums">
                  Validations: {selectedLicense.validationCount || 0}
                </span>
              </div>

              {selectedLicense.linkedDevice ? (
                <div className="space-y-1.5 text-slate-300 text-[11px] font-mono">
                  <div className="flex justify-between gap-2 border-b border-slate-800/60 pb-1">
                    <span className="text-slate-400 shrink-0">Phone Model:</span>
                    <strong className="text-white text-right break-words">{selectedLicense.linkedDevice.deviceModel}</strong>
                  </div>
                  <div className="flex justify-between gap-2 border-b border-slate-800/60 pb-1">
                    <span className="text-slate-400 shrink-0">Device ID:</span>
                    <span className="text-teal-300 truncate max-w-[170px] sm:max-w-[240px]" title={selectedLicense.linkedDevice.deviceId}>
                      {selectedLicense.linkedDevice.deviceId}
                    </span>
                  </div>
                  {selectedLicense.linkedDevice.androidVersion && (
                    <div className="flex justify-between gap-2 border-b border-slate-800/60 pb-1">
                      <span className="text-slate-400 shrink-0">Android:</span>
                      <span className="text-slate-200 text-right">{selectedLicense.linkedDevice.androidVersion}</span>
                    </div>
                  )}
                  {selectedLicense.linkedDevice.appVersion && (
                    <div className="flex justify-between gap-2 border-b border-slate-800/60 pb-1">
                      <span className="text-slate-400 shrink-0">App Version:</span>
                      <span className="text-slate-200 text-right">{selectedLicense.linkedDevice.appVersion}</span>
                    </div>
                  )}
                  <div className="flex justify-between gap-2 text-slate-400 text-[10px] pt-0.5">
                    <span className="shrink-0">Bound At:</span>
                    <span className="text-right">{formatTimestamp(selectedLicense.linkedDevice.linkedAt)}</span>
                  </div>
                </div>
              ) : selectedLicense.lastUnboundDeviceId ? (
                <div className="p-2.5 rounded-lg bg-amber-950/20 border border-amber-500/20 text-amber-200/90 text-xs space-y-1">
                  <div>
                    <strong>Device Unbound:</strong> Previous phone binding was cleared. Ready to bind to a replacement phone or restore verified owner device.
                  </div>
                  <div className="text-[11px] font-mono text-slate-300 break-all">
                    Last Unbound Device ID: <span className="text-teal-300">{selectedLicense.lastUnboundDeviceId}</span>
                  </div>
                </div>
              ) : (
                <div className="p-2.5 rounded-lg bg-amber-950/20 border border-amber-500/20 text-amber-200/90 text-xs">
                  <strong>No Phone Bound:</strong> This license key has not been activated on any phone yet.
                  It will bind automatically to the first phone that activates it.
                </div>
              )}

              {selectedLicense.unbindCount > 0 && (
                <div className="pt-2 border-t border-slate-800/80 flex flex-wrap items-center justify-between gap-2 text-[10px] font-mono text-slate-400">
                  <span>
                    Unbinds: {selectedLicense.unbindCount} (v{selectedLicense.bindingVersion || 1})
                  </span>
                  {selectedLicense.lastUnboundAt && (
                    <span>Last Unbound: {formatTimestamp(selectedLicense.lastUnboundAt)}</span>
                  )}
                </div>
              )}

              {selectedLicense.status === 'revoked' && (
                <div className="pt-2 border-t border-red-900/50 text-red-300 text-[11px]">
                  <strong>Revoked:</strong> {selectedLicense.revokeReason || 'Revoked by admin'} (
                  {formatTimestamp(selectedLicense.revokedAt)})
                </div>
              )}

              {(() => {
                const ownerDiagnosis = diagnoseOwnerDeviceRestorationEligibility(selectedLicense);
                if (
                  ownerDiagnosis.isCanonicalOwner &&
                  !ownerDiagnosis.eligible &&
                  selectedLicense.status !== 'revoked' &&
                  !selectedLicense.linkedDevice
                ) {
                  return (
                    <div
                      data-testid="owner-restore-ineligible-note"
                      className="pt-2 border-t border-slate-800/80 text-[11px] text-slate-400 leading-relaxed"
                    >
                      <strong className="text-slate-300">Owner Restoration Status:</strong>{' '}
                      {ownerDiagnosis.reason}
                    </div>
                  );
                }
                return null;
              })()}
            </div>

            {/* Administrative Action Controls (1. Unbind/Rebind or Restore Owner Device, 2. Revoke License) */}
            <div className="space-y-2.5 pt-1">
              {/* 1. UNBIND / REBIND ACTION (Only if active and has bound phone) */}
              {selectedLicense.status === 'active' && selectedLicense.linkedDevice && (
                <button
                  type="button"
                  disabled={submittingAction}
                  onClick={() => openActionConfirmDialog('rebind', selectedLicense)}
                  className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 min-h-[44px] sm:min-h-[40px] rounded-xl font-semibold text-xs text-amber-300 bg-amber-950/30 hover:bg-amber-900/40 border border-amber-500/30 transition-colors cursor-pointer disabled:opacity-50"
                >
                  <Smartphone className="w-3.5 h-3.5 shrink-0" />
                  <span>Unbind / Rebind</span>
                </button>
              )}

              {/* 2. RESTORE OWNER DEVICE (REALME P1 5G) ACTION (Only for canonical owner license when eligible, positioned above Revoke License) */}
              {isEligibleForOwnerDeviceRestoration(selectedLicense) && (
                <button
                  type="button"
                  disabled={submittingAction}
                  onClick={() => openActionConfirmDialog('restore_device', selectedLicense)}
                  className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 min-h-[44px] sm:min-h-[40px] rounded-xl font-semibold text-xs text-teal-200 bg-teal-950/40 hover:bg-teal-900/50 border border-teal-400/40 transition-colors cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw className="w-3.5 h-3.5 shrink-0" />
                  <span>Restore Owner Device (Realme P1 5G)</span>
                </button>
              )}

              {/* 3. REPLACE LICENSE KEY ACTION (For Vercel-era legacy or unrecoverable keys) */}
              <button
                type="button"
                disabled={submittingAction}
                onClick={() => openActionConfirmDialog('replace_key', selectedLicense)}
                className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 min-h-[44px] sm:min-h-[40px] rounded-xl font-semibold text-xs text-cyan-300 bg-cyan-950/40 hover:bg-cyan-900/50 border border-cyan-500/30 transition-colors cursor-pointer disabled:opacity-50"
              >
                <Key className="w-3.5 h-3.5 shrink-0" />
                <span>Replace License Key</span>
              </button>

              {/* 4. REVOKE LICENSE ACTION (If not revoked) */}
              {selectedLicense.status !== 'revoked' && (
                <button
                  type="button"
                  disabled={submittingAction}
                  onClick={() => openActionConfirmDialog('revoke', selectedLicense)}
                  className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 min-h-[44px] sm:min-h-[40px] rounded-xl font-semibold text-xs text-red-300 bg-red-950/40 hover:bg-red-900/50 border border-red-500/30 transition-colors cursor-pointer disabled:opacity-50"
                >
                  <Ban className="w-3.5 h-3.5 shrink-0" />
                  <span>Revoke License</span>
                </button>
              )}
            </div>

            {/* Audit History Log */}
            <div className="pt-3 border-t border-slate-800 space-y-2">
              <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-slate-300">
                <Activity className="w-3.5 h-3.5 text-teal-400" />
                <span>Audit History ({selectedLicense.auditLog?.length || 0})</span>
              </div>
              <div className="max-h-48 overflow-y-auto space-y-2 pr-1">
                {(selectedLicense.auditLog || [])
                  .slice()
                  .reverse()
                  .map((entry) => (
                    <div
                      key={entry.id}
                      className="p-2.5 rounded-lg bg-[#050d12] border border-slate-800/80 text-[11px] space-y-0.5"
                    >
                      <div className="flex items-center justify-between gap-2 text-slate-400 font-mono text-[10px]">
                        <span
                          className={`uppercase font-semibold ${
                            entry.action === 'device_unbound' ||
                            entry.action === 'device_rebound' ||
                            entry.action === 'refund_review'
                              ? 'text-amber-300'
                              : entry.action === 'revoked' ||
                                  entry.action === 'chargeback_review'
                                ? 'text-red-300'
                                : 'text-teal-300'
                          }`}
                        >
                          {entry.action === 'device_unbound'
                            ? 'DEVICE UNBOUND (USER)'
                            : entry.action === 'device_rebound'
                              ? 'DEVICE UNBOUND / REBOUND (ADMIN)'
                              : entry.action.replace(/_/g, ' ')}
                        </span>
                        <span>{formatTimestamp(entry.timestamp)}</span>
                      </div>
                      <p className="text-slate-200 leading-relaxed">{entry.details}</p>
                      <div className="text-[10px] text-slate-500">Actor: {entry.actor}</div>
                    </div>
                  ))}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* CONFIRMATION POPUP MODAL FOR ALL THREE ADMIN LICENSE ACTIONS */}
      {confirmDialog && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="license-action-confirm-title"
          onClick={closeActionConfirmDialog}
          className="fixed inset-0 z-[100] flex items-center justify-center p-3 sm:p-4 bg-black/75 backdrop-blur-sm animate-fade-in"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className={`w-full max-w-md max-h-[90dvh] overflow-y-auto rounded-2xl bg-[#071319] border p-4 sm:p-6 shadow-2xl space-y-4 ${
              confirmDialog.action === 'revoke' || confirmDialog.action === 'delete'
                ? 'border-red-500/40'
                : confirmDialog.action === 'restore_device'
                  ? 'border-teal-400/40'
                  : confirmDialog.action === 'replace_key'
                    ? 'border-cyan-500/40'
                    : 'border-amber-500/40'
            }`}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <div
                  className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 border ${
                    confirmDialog.action === 'revoke' || confirmDialog.action === 'delete'
                      ? 'bg-red-500/15 border-red-500/30 text-red-300'
                      : confirmDialog.action === 'restore_device'
                        ? 'bg-teal-500/15 border-teal-400/30 text-teal-300'
                        : confirmDialog.action === 'replace_key'
                          ? 'bg-cyan-500/15 border-cyan-400/30 text-cyan-300'
                          : 'bg-amber-500/15 border-amber-500/30 text-amber-300'
                  }`}
                >
                  {confirmDialog.action === 'delete' ? (
                    <Trash2 className="w-4 h-4" />
                  ) : confirmDialog.action === 'revoke' ? (
                    <Ban className="w-4 h-4" />
                  ) : confirmDialog.action === 'restore_device' ? (
                    <RefreshCw className="w-4 h-4" />
                  ) : confirmDialog.action === 'replace_key' ? (
                    <Key className="w-4 h-4" />
                  ) : (
                    <Smartphone className="w-4 h-4" />
                  )}
                </div>
                <div className="min-w-0">
                  <h4
                    id="license-action-confirm-title"
                    className="text-sm sm:text-base font-bold text-white break-words"
                  >
                    {confirmDialog.action === 'delete'
                      ? 'Confirm Delete Revoked License'
                      : confirmDialog.action === 'rebind'
                        ? 'Confirm Unbind / Rebind'
                        : confirmDialog.action === 'restore_device'
                          ? 'Confirm Restore Owner Device (Realme P1 5G)'
                          : confirmDialog.action === 'replace_key'
                            ? 'Confirm Replace License Key'
                            : 'Confirm Revoke License'}
                  </h4>
                  <p className="text-[11px] font-mono text-slate-400 break-all">
                    {confirmDialog.license.maskedKey} · {confirmDialog.license.customerEmail}
                  </p>
                </div>
              </div>

              <button
                type="button"
                disabled={submittingAction}
                onClick={closeActionConfirmDialog}
                aria-label="Close confirmation dialog"
                className="p-2 min-h-[44px] min-w-[44px] flex items-center justify-center rounded-lg text-slate-400 hover:text-white hover:bg-slate-800/70 transition-colors cursor-pointer disabled:opacity-50 shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleExecuteConfirmedAction} className="space-y-4">
              {confirmDialog.action === 'rebind' && (
                <div className="p-3.5 rounded-xl bg-amber-950/25 border border-amber-500/25 text-xs text-amber-100/90 space-y-2 leading-relaxed">
                  <p>
                    <strong>Operation: Administrative Unbind for Rebind.</strong> This action unbinds the currently bound device (
                    <strong className="text-white">
                      {confirmDialog.license.linkedDevice?.deviceModel || 'Current Phone'}
                    </strong>
                    ) from this license.
                  </p>
                  <p className="text-amber-200/80 text-[11px]">
                    The license will return to <strong>Unactivated</strong> status so the user can rebind it by activating on a replacement Android phone. The previous device will receive an immediate unbind notification.
                  </p>
                </div>
              )}

              {confirmDialog.action === 'revoke' && (
                <div className="p-3.5 rounded-xl bg-red-950/30 border border-red-500/30 text-xs text-red-100/90 space-y-2 leading-relaxed">
                  <p>
                    <strong>Warning: Revoking this license permanently disables its entitlement.</strong>
                  </p>
                  <p className="text-red-200/80 text-[11px]">
                    Any bound Android device ({confirmDialog.license.linkedDevice?.deviceModel || 'if active'}) will immediately lose access to Zoya pro features and cannot reactivate this license key.
                  </p>
                </div>
              )}

              {confirmDialog.action === 'restore_device' && (
                <div className="p-3.5 rounded-xl bg-teal-950/30 border border-teal-400/30 text-xs text-teal-100/90 space-y-2 leading-relaxed">
                  <p>
                    <strong>Restore Verified Original Device Binding:</strong> This will restore the canonical owner&apos;s original verified{' '}
                    <strong className="text-white">{CANONICAL_OWNER_DEVICE_MODEL}</strong> device binding on this license.
                  </p>
                  <div className="text-[11px] font-mono text-slate-300 bg-[#050d12] p-2.5 rounded-lg border border-slate-800 space-y-1">
                    <div>
                      Model: <strong className="text-teal-300">{CANONICAL_OWNER_DEVICE_MODEL}</strong>
                    </div>
                    <div className="break-all">
                      Device ID: <strong className="text-teal-300">{confirmDialog.license.lastUnboundDeviceId}</strong>
                    </div>
                  </div>
                </div>
              )}

              {confirmDialog.action === 'replace_key' && (
                <div className="p-3.5 rounded-xl bg-cyan-950/30 border border-cyan-500/30 text-xs text-cyan-100/90 space-y-2 leading-relaxed">
                  <p>
                    <strong>Warning: Replacing this license key will immediately invalidate the old unrecoverable key.</strong>
                  </p>
                  <p className="text-cyan-200/80 text-[11px]">
                    The old key will stop working immediately. A new cryptographically secure lifetime key will be generated and assigned to this exact license record, preserving customer ownership, lifetime status, device binding, and activation history.
                  </p>
                </div>
              )}

              {confirmDialog.action === 'delete' && (
                <div className="p-3.5 rounded-xl bg-red-950/30 border border-red-500/30 text-xs text-red-100/90 space-y-2 leading-relaxed">
                  <p>
                    <strong>Permanently delete this revoked license?</strong>
                  </p>
                  <p className="text-red-200/80 text-[11px]">
                    This removes only this revoked license from Admin License Management and the customer&apos;s Account Dashboard. Payment orders, claims, webhook events, and financial audit records remain preserved. The customer can purchase a new Lifetime License in the future.
                  </p>
                </div>
              )}

              {confirmDialog.action !== 'delete' && (
                <div>
                  <label
                    htmlFor="license-confirm-reason-input"
                    className="block text-[11px] font-medium text-slate-300 mb-1.5"
                  >
                    Audit Note / Reason
                  </label>
                  <input
                    id="license-confirm-reason-input"
                    type="text"
                    maxLength={300}
                    disabled={submittingAction}
                    value={confirmReason}
                    onChange={(e) => setConfirmReason(e.target.value)}
                    placeholder={
                      confirmDialog.action === 'rebind'
                        ? 'Reason for unbinding / rebinding device'
                        : confirmDialog.action === 'restore_device'
                          ? 'Reason for restoring verified Realme P1 5G binding'
                          : confirmDialog.action === 'replace_key'
                            ? 'Reason for replacing license key'
                            : 'Reason for revoking license entitlement'
                    }
                    className="w-full px-3 py-2 bg-[#050d12] border border-slate-700 rounded-xl text-xs text-white focus:outline-none focus:border-teal-400 disabled:opacity-60"
                  />
                </div>
              )}

              <div className="flex flex-col-reverse sm:flex-row items-stretch sm:items-center justify-end gap-2.5 pt-2">
                <button
                  type="button"
                  disabled={submittingAction}
                  onClick={closeActionConfirmDialog}
                  className="px-4 py-2.5 min-h-[44px] rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold text-xs transition-colors cursor-pointer disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submittingAction}
                  className={`inline-flex items-center justify-center gap-2 px-5 py-2.5 min-h-[44px] rounded-xl font-bold text-xs transition-colors cursor-pointer disabled:opacity-50 ${
                    confirmDialog.action === 'revoke' || confirmDialog.action === 'delete'
                      ? 'bg-red-600 hover:bg-red-500 text-white'
                      : confirmDialog.action === 'restore_device'
                        ? 'bg-teal-400 hover:bg-teal-300 text-slate-950'
                        : confirmDialog.action === 'replace_key'
                          ? 'bg-cyan-400 hover:bg-cyan-300 text-slate-950'
                          : 'bg-amber-500 hover:bg-amber-400 text-slate-950'
                  }`}
                >
                  {submittingAction && <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />}
                  <span>
                    {submittingAction
                      ? confirmDialog.action === 'delete'
                        ? 'Deleting...'
                        : 'Processing...'
                      : confirmDialog.action === 'delete'
                        ? 'Delete Revoked License'
                        : 'Confirm'}
                  </span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ANDROID VALIDATION API SPECIFICATION FOOTER */}
      <div className="p-4 sm:p-5 rounded-2xl bg-[#071319] border border-slate-800 space-y-2 text-xs text-slate-300">
        <div className="flex items-center gap-2 font-bold text-white">
          <FileText className="w-4 h-4 text-teal-400 shrink-0" />
          <span>Zoya Android App Integration — One-Phone Lifetime License API</span>
        </div>
        <p className="text-slate-400 leading-relaxed break-words">
          The Zoya Android client activates and validates lifetime keys via <code className="text-teal-300 font-mono">POST /api/licenses/validate</code> or <code className="text-teal-300 font-mono">POST /api/licenses/activate</code> with JSON payload{' '}
          <code className="text-slate-200 font-mono break-all">{`{ "licenseKey": "ZOYA-XXXX-XXXX-XXXX", "deviceInfo": { "deviceId", "deviceModel", "androidVersion", "appVersion" } }`}</code>.
          On first activation, the key binds permanently to the phone&apos;s device ID. Any other phone receives <code className="text-red-300 font-mono">403 DEVICE_MISMATCH</code>. The authenticated phone receives a cryptographically signed entitlement token containing its bound device ID with 30-day offline grace during cloud outages.
        </p>
      </div>
    </div>
  );
};
