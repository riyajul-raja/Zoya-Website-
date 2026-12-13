import React, { useState, useEffect, useRef } from 'react';
import {
  Upload,
  CheckCircle2,
  AlertTriangle,
  Layers,
  Trash2,
  RefreshCw,
  ExternalLink,
  ShieldCheck,
  Server,
  Download,
  AlertCircle,
  Loader2,
  Cpu,
  PackageCheck,
  Clock,
  Bell,
  Send,
  Key,
} from 'lucide-react';
import { ReleaseMetadata } from '../../../server/storage';
import {
  inspectApkFile,
  ClientApkMetadata,
  OFFICIAL_ZOYA_PACKAGE,
} from '../../utils/apkParser';
import { LicenseManager } from './LicenseManager';

interface ReleaseManagerProps {
  token: string;
  onReleasePublished: () => void;
  onUnauthorized?: () => void;
}

export const ReleaseManager: React.FC<ReleaseManagerProps> = ({
  token,
  onReleasePublished,
  onUnauthorized,
}) => {
  const [releases, setReleases] = useState<ReleaseMetadata[]>([]);
  const [loadingReleases, setLoadingReleases] = useState(true);
  const [activeTab, setActiveTab] = useState<
    'upload' | 'licenses' | 'notify' | 'history' | 'storage-config'
  >('upload');

  // APK Inspection & Upload State
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [inspectingApk, setInspectingApk] = useState<boolean>(false);
  const [extractedApk, setExtractedApk] = useState<ClientApkMetadata | null>(null);
  const [cachedBuffer, setCachedBuffer] = useState<ArrayBuffer | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);

  const [uploadProgress, setUploadProgress] = useState<number>(0);
  const [uploading, setUploading] = useState<boolean>(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadedDraft, setUploadedDraft] = useState<ReleaseMetadata | null>(null);
  const [uploadStatusText, setUploadStatusText] = useState<string>('');
  const [uploadedChunkCount, setUploadedChunkCount] = useState<number>(0);
  const [totalChunkCount, setTotalChunkCount] = useState<number>(0);

  // Resumable upload session ref so retrying a failed upload skips already-uploaded chunks
  const uploadSessionRef = useRef<{
    fileFingerprint: string;
    storageKey: string;
    totalChunks: number;
    uploadedChunks: Set<number>;
  } | null>(null);
  const uploadingRef = useRef<boolean>(false);

  // Publish Form State (Only Release Notes is manual; all APK metadata & server date are automatic)
  const [releaseNotes, setReleaseNotes] = useState('');
  const [publishing, setPublishing] = useState(false);
  const [publishMessage, setPublishMessage] = useState<{ type: 'success' | 'warning' | 'error'; text: string } | null>(null);

  // Manual Push Notification State
  const [notifTitle, setNotifTitle] = useState('');
  const [notifMessage, setNotifMessage] = useState('');
  const [notifConfirming, setNotifConfirming] = useState(false);
  const [sendingNotif, setSendingNotif] = useState(false);
  const [notifRequestId, setNotifRequestId] = useState(() => `req_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`);
  const [notifFeedback, setNotifFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Delete confirmation state
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  // In-place Legacy Release -> GitHub Releases Migration State
  const [migratingReleaseId, setMigratingReleaseId] = useState<string | null>(null);
  const [migrationFile, setMigrationFile] = useState<File | null>(null);
  const [migrationInspecting, setMigrationInspecting] = useState(false);
  const [migrationMeta, setMigrationMeta] = useState<ClientApkMetadata | null>(null);
  const [migrationBuffer, setMigrationBuffer] = useState<ArrayBuffer | null>(null);
  const [migrationError, setMigrationError] = useState<string | null>(null);
  const [migrationUploading, setMigrationUploading] = useState(false);
  const [migrationProgress, setMigrationProgress] = useState(0);
  const [migrationStatusText, setMigrationStatusText] = useState('');
  const [migrationSuccess, setMigrationSuccess] = useState<string | null>(null);
  const migrationFileInputRef = useRef<HTMLInputElement>(null);

  // Read-only GitHub Releases connection & Contents Read/Write permission verification state
  const [ghTesting, setGhTesting] = useState(false);
  const [ghTestResult, setGhTestResult] = useState<{
    status: 'PASS' | 'FAIL';
    pass: boolean;
    configured: boolean;
    owner: string;
    repo: string;
    repoAccessible: boolean;
    visibility: string | null;
    contentsRead: boolean;
    contentsWrite: boolean;
    releasesEndpointAccessible: boolean;
    reason: string;
  } | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);

  const isLegacyMigrationCandidate = (rel: ReleaseMetadata): boolean =>
    Boolean(
      rel.isPublished &&
        rel.storageBackend !== 'github' &&
        !rel.githubDownloadUrl &&
        !rel.githubAssetId
    );

  const resetMigrationState = (nextReleaseId: string | null = null) => {
    setMigratingReleaseId(nextReleaseId);
    setMigrationFile(null);
    setMigrationInspecting(false);
    setMigrationMeta(null);
    setMigrationBuffer(null);
    setMigrationError(null);
    setMigrationUploading(false);
    setMigrationProgress(0);
    setMigrationStatusText('');
    if (migrationFileInputRef.current) {
      migrationFileInputRef.current.value = '';
    }
  };

  const handleMigrationFileSelect = async (rel: ReleaseMetadata, file: File | null) => {
    setMigrationFile(file);
    setMigrationMeta(null);
    setMigrationBuffer(null);
    setMigrationError(null);
    setMigrationSuccess(null);
    setMigrationProgress(0);
    setMigrationStatusText('');

    if (!file) return;

    setMigrationInspecting(true);
    try {
      const { metadata, arrayBuffer } = await inspectApkFile(file);
      setMigrationMeta(metadata);

      if (metadata.packageName !== (rel.applicationId || OFFICIAL_ZOYA_PACKAGE)) {
        setMigrationError(
          `Package mismatch: selected APK is "${metadata.packageName}", expected "${rel.applicationId || OFFICIAL_ZOYA_PACKAGE}".`
        );
        return;
      }

      if (metadata.versionName.trim() !== String(rel.versionName || '').trim()) {
        setMigrationError(
          `Version name mismatch: selected APK is v${metadata.versionName}, expected v${rel.versionName}.`
        );
        return;
      }

      if (metadata.versionCode !== Number(rel.versionCode)) {
        setMigrationError(
          `Version code mismatch: selected APK is build ${metadata.versionCode}, expected build ${rel.versionCode}.`
        );
        return;
      }

      if (metadata.fileSize !== Number(rel.fileSize)) {
        setMigrationError(
          `Exact file size mismatch: selected APK is ${metadata.fileSize.toLocaleString()} bytes, expected ${Number(rel.fileSize).toLocaleString()} bytes.`
        );
        return;
      }

      if (metadata.sha256.toLowerCase() !== String(rel.sha256 || '').trim().toLowerCase()) {
        setMigrationError(
          `SHA-256 checksum mismatch: selected APK has ${metadata.sha256}, expected ${rel.sha256}. Refusing migration.`
        );
        return;
      }

      setMigrationBuffer(arrayBuffer);
    } catch (err: unknown) {
      setMigrationError(
        err instanceof Error
          ? err.message
          : 'Failed to inspect APK file for migration. Ensure it is the original uncorrupted APK.'
      );
    } finally {
      setMigrationInspecting(false);
    }
  };

  const handleMigrateLegacyRelease = async (rel: ReleaseMetadata) => {
    if (
      !migrationFile ||
      !migrationMeta ||
      !migrationBuffer ||
      migrationError ||
      migrationUploading
    ) {
      return;
    }

    setMigrationUploading(true);
    setMigrationError(null);
    setMigrationSuccess(null);
    setMigrationProgress(2);
    setMigrationStatusText(
      `Streaming verified ${migrationMeta.fileSizeFormatted} APK to GitHub Releases (${rel.id})...`
    );

    try {
      const totalBytes = migrationBuffer.byteLength;
      const result = await new Promise<{ status: number; data: any }>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open(
          'POST',
          `/api/admin/releases/${encodeURIComponent(rel.id)}/migrate-github`,
          true
        );
        xhr.withCredentials = true;
        xhr.timeout = 300000;
        xhr.setRequestHeader('Authorization', `Bearer ${token}`);
        xhr.setRequestHeader('Content-Type', 'application/vnd.android.package-archive');
        xhr.setRequestHeader('x-filename', migrationFile.name);
        xhr.setRequestHeader('x-file-size', String(totalBytes));
        xhr.setRequestHeader('x-file-sha256', migrationMeta.sha256.toLowerCase());
        xhr.setRequestHeader('x-version-name', migrationMeta.versionName);
        xhr.setRequestHeader('x-version-code', String(migrationMeta.versionCode));

        xhr.upload.onprogress = (ev) => {
          const loaded = Math.min(totalBytes, ev.lengthComputable ? ev.loaded : 0);
          const pct = Math.min(92, Math.max(4, Math.round((loaded / totalBytes) * 92)));
          setMigrationProgress(pct);
          setMigrationStatusText(
            `Uploading to GitHub Draft Release (${(loaded / (1024 * 1024)).toFixed(2)} MB / ${(totalBytes / (1024 * 1024)).toFixed(2)} MB)...`
          );
        };

        xhr.upload.onload = () => {
          setMigrationProgress(96);
          setMigrationStatusText(
            'Verifying GitHub asset, AndroidManifest.xml, and updating Firestore metadata...'
          );
        };

        xhr.onload = () => {
          let parsed: any = {};
          try {
            parsed = xhr.responseText ? JSON.parse(xhr.responseText) : {};
          } catch {
            // handled below
          }
          resolve({ status: xhr.status, data: parsed });
        };

        xhr.onerror = () => reject(new Error('Network error during GitHub Releases migration upload.'));
        xhr.ontimeout = () => reject(new Error('Upload timed out during GitHub Releases migration.'));

        xhr.send(
          new Blob([migrationBuffer], { type: 'application/vnd.android.package-archive' })
        );
      });

      if (result.status === 401) {
        onUnauthorized?.();
        throw new Error('Unauthorized (HTTP 401): Your admin session expired. Please sign in again.');
      }

      if (result.status < 200 || result.status >= 300 || !result.data?.success) {
        throw new Error(
          result.data?.error || `Migration failed with HTTP ${result.status}.`
        );
      }

      setMigrationProgress(100);
      setMigrationSuccess(
        result.data.message ||
          `Release ${rel.versionName} (${rel.id}) is now backed by GitHub Releases.`
      );
      resetMigrationState(null);
      await fetchReleases();
      onReleasePublished();
    } catch (err: unknown) {
      setMigrationError(err instanceof Error ? err.message : 'GitHub migration failed.');
    } finally {
      setMigrationUploading(false);
    }
  };

  const handleTestGitHubConnection = async () => {
    if (ghTesting) return;
    setGhTesting(true);
    try {
      const res = await fetch('/api/admin/github-test', {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
        },
        credentials: 'include',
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
        data = {};
      }
      setGhTestResult({
        status: data.status === 'PASS' ? 'PASS' : 'FAIL',
        pass: Boolean(data.pass),
        configured: Boolean(data.configured),
        owner: typeof data.owner === 'string' ? data.owner : 'riyajul-raja',
        repo: typeof data.repo === 'string' ? data.repo : 'Zoya-Releases',
        repoAccessible: Boolean(data.repoAccessible),
        visibility: typeof data.visibility === 'string' ? data.visibility : null,
        contentsRead: Boolean(data.contentsRead),
        contentsWrite: Boolean(data.contentsWrite),
        releasesEndpointAccessible: Boolean(data.releasesEndpointAccessible),
        reason:
          typeof data.reason === 'string' && data.reason.trim()
            ? data.reason
            : res.ok
              ? 'Read-only check completed.'
              : `HTTP ${res.status}: Failed to verify GitHub connection.`,
      });
    } catch (err: any) {
      setGhTestResult({
        status: 'FAIL',
        pass: false,
        configured: false,
        owner: 'riyajul-raja',
        repo: 'Zoya-Releases',
        repoAccessible: false,
        visibility: null,
        contentsRead: false,
        contentsWrite: false,
        releasesEndpointAccessible: false,
        reason: err?.message || 'Network error while calling /api/admin/github-test.',
      });
    } finally {
      setGhTesting(false);
    }
  };

  const fetchReleases = async () => {
    setLoadingReleases(true);
    try {
      const res = await fetch('/api/admin/releases', {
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
        console.warn('Non-JSON response received from /api/admin/releases:', rawText);
      }
      if (res.ok && data.success && Array.isArray(data.releases)) {
        setReleases(data.releases);
      }
    } catch (err) {
      console.error('Failed to fetch releases:', err);
    } finally {
      setLoadingReleases(false);
    }
  };

  useEffect(() => {
    fetchReleases();
  }, [token]);

  // Identify latest published release for version code validation
  const publishedReleases = releases.filter((r) => r.isPublished);
  const latestPublished =
    publishedReleases.length > 0
      ? [...publishedReleases].sort((a, b) => b.versionCode - a.versionCode)[0]
      : null;

  // Automatically inspect the selected APK file and validate embedded metadata
  const handleFileSelection = async (file: File | null) => {
    setSelectedFile(file);
    setExtractedApk(null);
    setCachedBuffer(null);
    setValidationError(null);
    setUploadError(null);
    setUploadedDraft(null);
    setPublishMessage(null);
    setUploadProgress(0);
    setUploadStatusText('');
    setUploadedChunkCount(0);
    setTotalChunkCount(0);
    uploadSessionRef.current = null;

    if (!file) return;

    setInspectingApk(true);
    try {
      const { metadata, arrayBuffer } = await inspectApkFile(file);

      // 1. Validate official Zoya package name
      if (metadata.packageName !== OFFICIAL_ZOYA_PACKAGE) {
        setExtractedApk(metadata);
        setValidationError(
          `Package name mismatch: This APK has package name "${metadata.packageName}", but the official Zoya Android package must be "${OFFICIAL_ZOYA_PACKAGE}".`
        );
        return;
      }

      // 2. Validate versionCode against the latest published release
      if (latestPublished && metadata.versionCode <= latestPublished.versionCode) {
        setExtractedApk(metadata);
        setValidationError(
          `Version code conflict: This APK has versionCode ${metadata.versionCode} (version ${metadata.versionName}), which is not higher than the currently published release (${latestPublished.versionName}, versionCode ${latestPublished.versionCode}). Please upload a newer build with versionCode > ${latestPublished.versionCode}.`
        );
        return;
      }

      const CHUNK_SIZE = 524288;
      setTotalChunkCount(Math.ceil(arrayBuffer.byteLength / CHUNK_SIZE));
      setExtractedApk(metadata);
      setCachedBuffer(arrayBuffer);
    } catch (err: unknown) {
      setValidationError(
        err instanceof Error
          ? err.message
          : 'Failed to read APK metadata. Please ensure the file is a valid, uncorrupted Android APK.'
      );
    } finally {
      setInspectingApk(false);
    }
  };

  // Formats raw fetch/HTTP errors into actionable diagnostics instead of generic "Failed to fetch"
  const describeUploadFailure = (
    err: unknown,
    contextLabel: string,
    completedCount: number,
    totalCount: number
  ): string => {
    const rawMsg = err instanceof Error ? err.message : String(err || 'Unknown network error');
    const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
    const isAbort =
      (err instanceof DOMException && err.name === 'AbortError') ||
      /aborted|timed out|timeout/i.test(rawMsg);
    const isNetworkFetchError =
      /failed to fetch|networkerror|load failed|network request failed|fetch failed/i.test(rawMsg);

    const resumeHint =
      completedCount > 0 && completedCount < totalCount
        ? ` (${completedCount}/${totalCount} chunks are already saved — click "Resume Upload" to continue without re-uploading completed chunks.)`
        : '';

    if (isOffline) {
      return `${contextLabel} failed: Your browser appears to be offline. Please check your internet connection.${resumeHint}`;
    }
    if (isAbort) {
      return `${contextLabel} timed out waiting for the server response. Connection was slow or interrupted.${resumeHint}`;
    }
    if (isNetworkFetchError) {
      return `${contextLabel} failed due to a network connection drop or server timeout (${rawMsg}).${resumeHint}`;
    }
    return `${rawMsg}${resumeHint}`;
  };

  // Chunked binary upload (512 KB chunks) with parallel workers, automatic per-chunk retry, and resumable progress
  const handleUploadApk = async () => {
    if (!selectedFile || !extractedApk || !cachedBuffer || validationError || uploadingRef.current) return;
    uploadingRef.current = true;

    const CHUNK_SIZE = 524288; // Preserve exact 512 KB chunk architecture
    const MAX_CHUNK_RETRIES = 4; // Up to 4 attempts per chunk on transient errors
    const CHUNK_TIMEOUT_MS = 30000; // 30s per 512 KB chunk request
    const FINALIZE_TIMEOUT_MS = 55000; // 55s for server-side 55-chunk reassembly & manifest verification
    const PARALLEL_WORKERS = 3; // 3 concurrent chunk uploads (~3x speedup without saturating connection)

    const uint8 = new Uint8Array(cachedBuffer);
    const totalBytes = uint8.byteLength;
    const totalChunks = Math.ceil(totalBytes / CHUNK_SIZE);
    const fileFingerprint = `${selectedFile.name}:${totalBytes}:${extractedApk.sha256}`;
    const safeBase = selectedFile.name.replace(/[^a-zA-Z0-9._-]/g, '_');

    // Reuse existing session if retrying the exact same APK file
    let session = uploadSessionRef.current;
    if (!session || session.fileFingerprint !== fileFingerprint || session.totalChunks !== totalChunks) {
      session = {
        fileFingerprint,
        storageKey: `${Date.now()}-${safeBase}`,
        totalChunks,
        uploadedChunks: new Set<number>(),
      };
      uploadSessionRef.current = session;
    }

    const { storageKey, uploadedChunks } = session;

    setUploadError(null);
    setUploading(true);
    setUploadedDraft(null);
    setPublishMessage(null);
    setTotalChunkCount(totalChunks);

    const formatMb = (bytes: number) => (bytes / (1024 * 1024)).toFixed(2);
    const totalMbStr = formatMb(totalBytes);

    // Helper: compute lowercase hex SHA-256 of a byte slice using WebCrypto
    const sha256HexSlice = async (bytes: Uint8Array): Promise<string> => {
      const ab =
        bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
          ? (bytes.buffer as ArrayBuffer)
          : (bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
      const digest = await crypto.subtle.digest('SHA-256', ab);
      const arr = new Uint8Array(digest);
      let hex = '';
      for (let i = 0; i < arr.length; i++) {
        hex += arr[i].toString(16).padStart(2, '0');
      }
      return hex;
    };

    // Transport negotiation: use zero-copy GitHub Draft Release streaming when supported by Worker,
    // otherwise fall through to the 512 KB chunked upload flow in local dev.
    const tryDirectGitHubStreamUpload = async (): Promise<boolean> => {
      let caps: { uploadMode?: string; maxFileSize?: number } | null = null;
      try {
        const capRes = await fetch('/api/admin/upload?phase=capabilities', {
          method: 'GET',
          headers: { Authorization: `Bearer ${token}` },
          credentials: 'include',
        });
        if (capRes.status === 401) {
          onUnauthorized?.();
          throw new Error(
            'Unauthorized (HTTP 401): Your admin session expired. Please sign in again.'
          );
        }
        if (capRes.ok) {
          const capJson = await capRes.json();
          if (capJson?.success && capJson.uploadMode === 'github_stream') {
            caps = capJson;
          } else if (capJson?.success && capJson.uploadMode === 'github_unconfigured') {
            throw new Error(
              'GitHub Releases storage is not configured on this server (missing GITHUB_RELEASES_TOKEN).'
            );
          }
        }
      } catch (err) {
        if (
          err instanceof Error &&
          (err.message.includes('HTTP 401') || err.message.includes('GITHUB_RELEASES_TOKEN'))
        ) {
          throw err;
        }
        return false;
      }

      if (!caps) {
        return false;
      }

      const MAX_STREAM_ATTEMPTS = 3;
      const sendGitHubStreamOnce = (): Promise<{ status: number; data: any }> =>
        new Promise((resolve, reject) => {
          const xhr = new XMLHttpRequest();
          xhr.open('POST', '/api/admin/upload?phase=github-stream', true);
          xhr.withCredentials = true;
          xhr.timeout = 300000; // 5 min ceiling for slow mobile/broadband uplinks
          xhr.setRequestHeader('Authorization', `Bearer ${token}`);
          xhr.setRequestHeader('Content-Type', 'application/vnd.android.package-archive');
          xhr.setRequestHeader('x-filename', selectedFile.name);
          xhr.setRequestHeader('x-file-size', String(totalBytes));
          xhr.setRequestHeader('x-file-sha256', extractedApk.sha256);
          xhr.setRequestHeader('x-version-name', extractedApk.versionName);
          xhr.setRequestHeader('x-version-code', String(extractedApk.versionCode));

          xhr.upload.onprogress = (ev) => {
            const loaded = Math.min(totalBytes, ev.lengthComputable ? ev.loaded : 0);
            const logicalDone = Math.min(totalChunks, Math.floor(loaded / CHUNK_SIZE));
            const pct = Math.min(94, Math.round((loaded / totalBytes) * 94));
            setUploadedChunkCount(logicalDone);
            setUploadProgress(pct);
            setUploadStatusText(
              `Uploading APK (${formatMb(loaded)} MB / ${totalMbStr} MB)...`
            );
          };

          xhr.upload.onload = () => {
            setUploadedChunkCount(totalChunks);
            setUploadProgress(96);
            setUploadStatusText(
              `Uploaded ${totalMbStr} MB. Verifying GitHub asset & AndroidManifest.xml on server...`
            );
          };

          xhr.onload = () => {
            let parsed: any = {};
            try {
              parsed = xhr.responseText ? JSON.parse(xhr.responseText) : {};
            } catch {
              // handled by status check
            }
            resolve({ status: xhr.status, data: parsed });
          };

          xhr.onerror = () => {
            reject(new Error('Network error while streaming APK to server.'));
          };

          xhr.ontimeout = () => {
            reject(new Error('Upload timed out while streaming APK to server.'));
          };

          xhr.send(new Blob([uint8 as BlobPart], { type: 'application/vnd.android.package-archive' }));
        });

      let lastErr: unknown = null;
      for (let attempt = 1; attempt <= MAX_STREAM_ATTEMPTS; attempt++) {
        try {
          if (attempt > 1) {
            setUploadProgress(0);
            setUploadedChunkCount(0);
            setUploadStatusText(
              `Retrying APK upload (attempt ${attempt}/${MAX_STREAM_ATTEMPTS})...`
            );
          } else {
            setUploadProgress(2);
            setUploadStatusText(`Streaming ${totalMbStr} MB APK to GitHub Draft Release...`);
          }

          const { status, data } = await sendGitHubStreamOnce();
          if (status === 401) {
            onUnauthorized?.();
            const authErr = new Error(
              'Unauthorized (HTTP 401): Your admin session expired during upload. Please sign in again.'
            );
            (authErr as any).nonRetryable = true;
            throw authErr;
          }

          if (status >= 200 && status < 300 && data?.success && data.draft) {
            setUploadProgress(100);
            setUploadedChunkCount(totalChunks);
            setUploadStatusText(
              `Verified APK (${totalMbStr} MB) · SHA-256 & AndroidManifest.xml verified.`
            );
            setUploadedDraft(data.draft);
            uploadSessionRef.current = null;
            fetchReleases();
            return true;
          }

          const err = new Error(
            data?.error || `APK upload failed (HTTP ${status}).`
          );
          if (status === 400 || status === 401 || status === 403 || status === 409) {
            (err as any).nonRetryable = true;
          }
          throw err;
        } catch (err) {
          lastErr = err;
          if ((err as any)?.nonRetryable) break;
          if (attempt < MAX_STREAM_ATTEMPTS) {
            const backoffMs = Math.round(900 * Math.pow(2, attempt - 1) + Math.random() * 250);
            await new Promise((r) => setTimeout(r, backoffMs));
          }
        }
      }

      throw lastErr instanceof Error
        ? lastErr
        : new Error('Failed to upload APK via GitHub Releases stream.');
    };

    const computeCompletedBytes = (completedSet: Set<number>): number => {
      let bytes = 0;
      completedSet.forEach((idx) => {
        const start = idx * CHUNK_SIZE;
        const end = Math.min(start + CHUNK_SIZE, totalBytes);
        bytes += Math.max(0, end - start);
      });
      return bytes;
    };

    const refreshProgressUi = (statusOverride?: string) => {
      const doneCount = uploadedChunks.size;
      const doneBytes = computeCompletedBytes(uploadedChunks);
      const pct = Math.min(95, Math.round((doneBytes / totalBytes) * 95));
      setUploadedChunkCount(doneCount);
      setUploadProgress(pct);
      if (statusOverride) {
        setUploadStatusText(statusOverride);
      } else {
        setUploadStatusText(
          `Uploading chunks (${doneCount}/${totalChunks}) · ${formatMb(doneBytes)} MB / ${totalMbStr} MB`
        );
      }
    };

    // Helper: upload a single 512 KB chunk slice with automatic exponential backoff retries
    const uploadSingleChunkWithRetry = async (chunkIndex: number): Promise<void> => {
      if (uploadedChunks.has(chunkIndex)) {
        return;
      }

      const start = chunkIndex * CHUNK_SIZE;
      const end = Math.min(start + CHUNK_SIZE, totalBytes);
      // Zero-copy view of ONLY this 512 KB chunk's bytes (never the full APK buffer)
      const chunkSlice = uint8.subarray(start, end);
      const expectedSize = chunkSlice.byteLength;

      let lastErr: unknown = null;

      for (let attempt = 1; attempt <= MAX_CHUNK_RETRIES; attempt++) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), CHUNK_TIMEOUT_MS);

        try {
          if (attempt > 1) {
            refreshProgressUi(
              `Retrying chunk ${chunkIndex + 1}/${totalChunks} (attempt ${attempt}/${MAX_CHUNK_RETRIES})...`
            );
          }

          const chunkUrl = `/api/admin/upload?phase=chunk&storageKey=${encodeURIComponent(
            storageKey
          )}&index=${chunkIndex}&totalChunks=${totalChunks}&expectedSize=${expectedSize}`;

          const chunkRes = await fetch(chunkUrl, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/octet-stream',
            },
            body: chunkSlice,
            signal: controller.signal,
          });

          clearTimeout(timer);

          if (chunkRes.status === 401) {
            onUnauthorized?.();
            throw new Error(
              'Unauthorized (HTTP 401): Your admin session expired during upload. Please sign in again.'
            );
          }

          const chunkText = await chunkRes.text();
          let chunkData: any = {};
          try {
            chunkData = chunkText ? JSON.parse(chunkText) : {};
          } catch {
            // Non-JSON error response (e.g. gateway 502/504 HTML)
          }

          if (!chunkRes.ok || !chunkData.success) {
            const serverReason =
              chunkData.error ||
              (chunkText ? chunkText.slice(0, 140).trim() : '') ||
              chunkRes.statusText ||
              `HTTP ${chunkRes.status}`;
            const statusErr = new Error(
              `Chunk ${chunkIndex + 1}/${totalChunks} failed (HTTP ${chunkRes.status}): ${serverReason}`
            );
            // Do not retry permanent client auth/CSRF errors (401/403)
            if (chunkRes.status === 401 || chunkRes.status === 403) {
              (statusErr as any).nonRetryable = true;
            }
            throw statusErr;
          }

          uploadedChunks.add(chunkIndex);
          refreshProgressUi();
          return;
        } catch (err: unknown) {
          clearTimeout(timer);
          lastErr = err;

          if ((err as any)?.nonRetryable) {
            break;
          }

          if (attempt < MAX_CHUNK_RETRIES) {
            // Exponential backoff with jitter: 600ms, 1400ms, 2800ms
            const backoffMs = Math.round(600 * Math.pow(2, attempt - 1) + Math.random() * 250);
            await new Promise((resolve) => setTimeout(resolve, backoffMs));
          }
        }
      }

      throw new Error(
        describeUploadFailure(
          lastErr,
          `Chunk ${chunkIndex + 1}/${totalChunks}`,
          uploadedChunks.size,
          totalChunks
        )
      );
    };

    // Helper: upload a list of chunk indices using bounded parallel workers
    const uploadChunkQueue = async (indicesToUpload: number[]) => {
      if (indicesToUpload.length === 0) return;

      // Always ensure chunk 0 is uploaded first so header/auth errors fail immediately
      if (indicesToUpload.includes(0) && !uploadedChunks.has(0)) {
        await uploadSingleChunkWithRetry(0);
      }

      const remaining = indicesToUpload.filter((idx) => !uploadedChunks.has(idx));
      if (remaining.length === 0) return;

      let cursor = 0;
      let firstError: Error | null = null;

      const workerCount = Math.min(PARALLEL_WORKERS, remaining.length);
      const workers = Array.from({ length: workerCount }, async () => {
        while (cursor < remaining.length && !firstError) {
          const nextIdx = remaining[cursor++];
          try {
            await uploadSingleChunkWithRetry(nextIdx);
          } catch (err) {
            if (!firstError) {
              firstError = err instanceof Error ? err : new Error(String(err));
            }
            return;
          }
        }
      });

      await Promise.all(workers);

      if (firstError) {
        throw firstError;
      }
    };

    try {
      // Attempt zero-copy GitHub Draft Release streaming when running on Cloudflare Workers
      const handledByGitHubStream = await tryDirectGitHubStreamUpload();
      if (handledByGitHubStream) {
        return;
      }

      // If resuming a previous session with partially uploaded chunks, sync with server status first
      if (uploadedChunks.size > 0) {
        refreshProgressUi(
          `Resuming upload from chunk ${uploadedChunks.size + 1}/${totalChunks} (${uploadedChunks.size} chunks already uploaded)...`
        );
        try {
          const statusRes = await fetch(
            `/api/admin/upload?phase=status&storageKey=${encodeURIComponent(
              storageKey
            )}&totalChunks=${totalChunks}`,
            {
              method: 'GET',
              headers: {
                Authorization: `Bearer ${token}`,
              },
            }
          );
          if (statusRes.ok) {
            const statusData = await statusRes.json();
            if (statusData?.success && Array.isArray(statusData.uploadedChunks)) {
              uploadedChunks.clear();
              statusData.uploadedChunks.forEach((idx: number) => {
                if (Number.isInteger(idx) && idx >= 0 && idx < totalChunks) {
                  uploadedChunks.add(idx);
                }
              });
            }
          }
        } catch {
          // Proceed with client-side tracked uploadedChunks if status probe fails
        }
      }

      refreshProgressUi();

      const allIndices = Array.from({ length: totalChunks }, (_, i) => i);
      const pendingIndices = allIndices.filter((i) => !uploadedChunks.has(i));

      // Step 1: Upload all missing chunks
      await uploadChunkQueue(pendingIndices);

      // Verify client-side that every chunk 0..totalChunks-1 completed before calling finalize
      if (uploadedChunks.size !== totalChunks) {
        const missingLocal = allIndices.filter((i) => !uploadedChunks.has(i));
        throw new Error(
          `Cannot finalize APK: ${missingLocal.length} chunk(s) have not finished uploading yet.`
        );
      }

      // Step 2: Finalize upload (with automatic repair if server reports any missing/corrupted chunks)
      for (let finalizeAttempt = 1; finalizeAttempt <= 2; finalizeAttempt++) {
        setUploadProgress(96);
        setUploadStatusText(
          `All ${totalChunks}/${totalChunks} chunks uploaded (${totalMbStr} MB). Verifying SHA-256 & AndroidManifest.xml on server...`
        );

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), FINALIZE_TIMEOUT_MS);

        let finalizeRes: Response;
        try {
          finalizeRes = await fetch('/api/admin/upload?phase=finalize', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              storageKey,
              fileName: selectedFile.name,
              fileSize: totalBytes,
              totalChunks,
              sha256: extractedApk.sha256,
            }),
            signal: controller.signal,
          });
        } catch (fetchErr) {
          clearTimeout(timer);
          throw new Error(
            describeUploadFailure(
              fetchErr,
              'Finalizing APK upload',
              uploadedChunks.size,
              totalChunks
            )
          );
        }
        clearTimeout(timer);

        if (finalizeRes.status === 401) {
          onUnauthorized?.();
          throw new Error(
            'Unauthorized (HTTP 401): Your admin session expired. Please sign in again.'
          );
        }

        const finalizeText = await finalizeRes.text();
        let finalizeData: any = {};
        try {
          finalizeData = finalizeText ? JSON.parse(finalizeText) : {};
        } catch {
          throw new Error(
            `Server returned an unexpected response while finalizing APK (HTTP ${finalizeRes.status}): ${
              finalizeText.slice(0, 120).trim() || finalizeRes.statusText
            }`
          );
        }

        // If server verification detected any missing/corrupted chunks, re-upload ONLY those chunks and retry finalize once
        if (
          !finalizeRes.ok &&
          finalizeData?.code === 'INCOMPLETE_OR_CORRUPTED_CHUNKS' &&
          finalizeAttempt === 1
        ) {
          const repairIndices: number[] = [
            ...(Array.isArray(finalizeData.missingChunks) ? finalizeData.missingChunks : []),
            ...(Array.isArray(finalizeData.corruptedChunks) ? finalizeData.corruptedChunks : []),
          ].filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < totalChunks);

          if (repairIndices.length > 0) {
            repairIndices.forEach((idx) => uploadedChunks.delete(idx));
            refreshProgressUi(
              `Re-uploading ${repairIndices.length} unverified chunk(s) reported by server...`
            );
            await uploadChunkQueue(repairIndices);
            continue;
          }
        }

        if (!finalizeRes.ok || !finalizeData.success) {
          throw new Error(
            finalizeData.error ||
              `Failed to finalize APK upload (HTTP ${finalizeRes.status}).`
          );
        }

        setUploadProgress(100);
        setUploadedChunkCount(totalChunks);
        setUploadStatusText(
          `Verified ${totalChunks}/${totalChunks} chunks (${totalMbStr} MB) · SHA-256 matches.`
        );
        setUploadedDraft(finalizeData.draft);
        uploadSessionRef.current = null;
        fetchReleases();
        return;
      }
    } catch (err: unknown) {
      setUploadedChunkCount(uploadedChunks.size);
      setUploadError(err instanceof Error ? err.message : 'APK upload failed.');
    } finally {
      uploadingRef.current = false;
      setUploading(false);
    }
  };

  const handlePublish = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!uploadedDraft) return;

    setPublishing(true);
    setPublishMessage(null);

    try {
      const res = await fetch('/api/admin/publish', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          draftId: uploadedDraft.id,
          releaseNotes: releaseNotes.trim(),
        }),
      });

      const rawText = await res.text();
      let data: any = {};
      try {
        data = rawText ? JSON.parse(rawText) : {};
      } catch {
        throw new Error(`Server returned error (${res.status}): ${rawText.slice(0, 100) || res.statusText}`);
      }

      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Failed to publish release');
      }

      const publishedRel: ReleaseMetadata = data.release;
      const notif = data.notification;
      let notifSummary = '';
      if (notif) {
        if (notif.sent) {
          notifSummary = ` FCM push notification ("${notif.title}") sent to topic "${notif.topic}".`;
        } else if (notif.alreadySent) {
          notifSummary = ` FCM push notification was already sent for this release version.`;
        } else if (!notif.configured) {
          notifSummary = ` (Note: Configure FIREBASE_SERVICE_ACCOUNT_JSON on Cloudflare Workers to enable Android push notifications.)`;
        } else if (notif.reason) {
          notifSummary = ` (FCM notice: ${notif.reason})`;
        }
      }

      setPublishMessage({
        type: 'success',
        text: `Release ${publishedRel.versionName} (versionCode ${publishedRel.versionCode}) published on ${publishedRel.releaseDate}! The public download button and manifest are now live.${notifSummary}`,
      });

      // Reset upload state
      setSelectedFile(null);
      setExtractedApk(null);
      setCachedBuffer(null);
      setUploadedDraft(null);
      setReleaseNotes('');
      if (fileInputRef.current) fileInputRef.current.value = '';

      fetchReleases();
      onReleasePublished();
    } catch (err: unknown) {
      setPublishMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'Error publishing release',
      });
    } finally {
      setPublishing(false);
    }
  };

  const handleDeleteRelease = async (id: string) => {
    setDeletingId(id);
    try {
      const res = await fetch(`/api/admin/releases/${id}`, {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });
      const rawText = await res.text();
      let data: any = {};
      try {
        data = rawText ? JSON.parse(rawText) : {};
      } catch {
        // Ignored
      }

      if (res.ok && data.success) {
        if (uploadedDraft?.id === id) {
          setUploadedDraft(null);
        }
        setConfirmDeleteId(null);
        fetchReleases();
        onReleasePublished();
      } else {
        setPublishMessage({
          type: 'error',
          text: data.error || `Could not delete release (${res.status})`,
        });
      }
    } catch {
      setPublishMessage({
        type: 'error',
        text: 'Network error when attempting to delete release.',
      });
    } finally {
      setDeletingId(null);
    }
  };

  // Step 1 of Manual Push Notification: Validate inputs and open confirmation view
  const handleInitiateNotification = (e: React.FormEvent) => {
    e.preventDefault();
    if (sendingNotif) return;

    setNotifFeedback(null);
    const trimmedTitle = notifTitle.trim();
    const trimmedMessage = notifMessage.trim();

    if (!trimmedTitle) {
      setNotifFeedback({ type: 'error', text: 'Notification Title is required.' });
      return;
    }
    if (trimmedTitle.length > 60) {
      setNotifFeedback({ type: 'error', text: 'Notification Title cannot exceed 60 characters.' });
      return;
    }
    if (!trimmedMessage) {
      setNotifFeedback({ type: 'error', text: 'Message is required.' });
      return;
    }
    if (trimmedMessage.length > 200) {
      setNotifFeedback({ type: 'error', text: 'Message cannot exceed 200 characters.' });
      return;
    }

    setNotifConfirming(true);
  };

  // Step 2 of Manual Push Notification: Confirm & send to authenticated backend endpoint
  const handleConfirmSendNotification = async () => {
    if (sendingNotif) return;

    const trimmedTitle = notifTitle.trim();
    const trimmedMessage = notifMessage.trim();
    if (!trimmedTitle || !trimmedMessage || trimmedTitle.length > 60 || trimmedMessage.length > 200) {
      setNotifConfirming(false);
      return;
    }

    setSendingNotif(true);
    setNotifFeedback(null);

    try {
      const res = await fetch('/api/admin/notify', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          title: trimmedTitle,
          message: trimmedMessage,
          requestId: notifRequestId,
        }),
      });

      const rawText = await res.text();
      let data: any = {};
      let isJson = false;
      try {
        if (rawText) {
          data = JSON.parse(rawText);
          isJson = true;
        }
      } catch {
        isJson = false;
      }

      if (!res.ok || !data.success) {
        if (res.status === 404) {
          throw new Error(
            data?.error
              ? `Endpoint not found (404): ${data.error}`
              : 'Notification endpoint not found (404): POST /api/admin/notify is not deployed on this server yet. Please sync the latest repository changes to GitHub and redeploy on Cloudflare Workers.'
          );
        }
        if (res.status === 401 || res.status === 403) {
          throw new Error(
            `Authentication failed (${res.status}): ${
              data?.error || 'Your administrator session has expired or is unauthorized. Please sign out and sign in again.'
            }`
          );
        }
        if (res.status === 503) {
          throw new Error(
            `Missing server credentials (503): ${
              data?.error ||
              'Firebase Cloud Messaging service-account credentials (FIREBASE_SERVICE_ACCOUNT_JSON) are not configured on the server.'
            }`
          );
        }
        if (res.status === 409) {
          throw new Error(
            data?.error || 'Duplicate notification prevented (409): An identical notification was just sent recently.'
          );
        }
        if (res.status === 400) {
          throw new Error(`Validation error (400): ${data?.error || 'Invalid notification title or message.'}`);
        }
        if (res.status === 502 || res.status === 500) {
          throw new Error(
            `FCM send failure (${res.status}): ${
              data?.error || 'Failed to dispatch push notification via Firebase Cloud Messaging.'
            }`
          );
        }
        if (!isJson) {
          throw new Error(`Unexpected non-JSON response from server (HTTP ${res.status}).`);
        }
        throw new Error(data?.error || `Failed to send notification (HTTP ${res.status}).`);
      }

      // Clear the form ONLY after the server confirms success
      setNotifTitle('');
      setNotifMessage('');
      setNotifConfirming(false);
      setNotifRequestId(`req_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`);
      setNotifFeedback({
        type: 'success',
        text: data.message || `Push notification "${trimmedTitle}" sent to topic "zoya_releases".`,
      });
    } catch (err: unknown) {
      setNotifConfirming(false);
      setNotifRequestId(`req_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`);
      setNotifFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to send push notification.',
      });
    } finally {
      setSendingNotif(false);
    }
  };

  // Active preview metadata (either from server-verified draft or client-inspected APK)
  const previewMeta = uploadedDraft
    ? {
        versionName: uploadedDraft.versionName,
        versionCode: uploadedDraft.versionCode,
        packageName: uploadedDraft.applicationId,
        fileSizeFormatted: uploadedDraft.fileSizeFormatted,
        fileSize: uploadedDraft.fileSize,
        minSdkVersion: uploadedDraft.minSdkVersion ?? null,
        targetSdkVersion: uploadedDraft.targetSdkVersion ?? null,
        minAndroidVersion: uploadedDraft.minAndroidVersion,
        targetAndroidVersion: uploadedDraft.targetAndroidVersion ?? null,
        sha256: uploadedDraft.sha256,
        fileName: uploadedDraft.fileName,
      }
    : extractedApk;

  const renderSendNotificationSection = () => (
    <section
      aria-labelledby="send-notification-heading"
      className="p-4 sm:p-6 rounded-2xl bg-[#071319] border border-teal-500/30 space-y-4"
    >
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-slate-800/80 pb-3">
        <div className="flex items-center gap-2.5">
          <div className="w-7 h-7 rounded-lg bg-teal-950 border border-teal-500/40 text-teal-300 flex items-center justify-center shrink-0">
            <Bell className="w-4 h-4" />
          </div>
          <div>
            <h4 id="send-notification-heading" className="text-sm sm:text-base font-bold text-white">
              Send Notification
            </h4>
            <p className="text-[11px] text-slate-400">
              Send a custom push notification to subscribed Zoya Android app users via topic{' '}
              <code className="text-teal-300 font-mono">zoya_releases</code>
            </p>
          </div>
        </div>
        <span className="text-[11px] font-mono text-slate-400">No APK upload required</span>
      </div>

      {notifFeedback && (
        <div
          role="status"
          className={`p-3.5 rounded-xl text-xs flex items-start gap-2.5 ${
            notifFeedback.type === 'success'
              ? 'bg-teal-950/40 border border-teal-500/40 text-teal-200'
              : 'bg-red-950/40 border border-red-500/40 text-red-200'
          }`}
        >
          {notifFeedback.type === 'success' ? (
            <CheckCircle2 className="w-4 h-4 text-teal-400 shrink-0 mt-0.5" />
          ) : (
            <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
          )}
          <span>{notifFeedback.text}</span>
        </div>
      )}

      <form onSubmit={handleInitiateNotification} className="space-y-4">
        <div>
          <div className="flex items-center justify-between gap-2 mb-1.5">
            <label htmlFor="manual-notif-title" className="block text-xs font-medium text-slate-300">
              Notification Title <span className="text-teal-400">*</span>
            </label>
            <span
              className={`text-[11px] font-mono ${
                notifTitle.length >= 60 ? 'text-amber-300 font-semibold' : 'text-slate-400'
              }`}
            >
              {notifTitle.length}/60
            </span>
          </div>
          <input
            id="manual-notif-title"
            type="text"
            required
            maxLength={60}
            disabled={sendingNotif || notifConfirming}
            value={notifTitle}
            onChange={(e) => {
              setNotifTitle(e.target.value.slice(0, 60));
              if (notifFeedback) setNotifFeedback(null);
            }}
            placeholder="e.g., New Zoya Voice Features Available"
            className="w-full px-3.5 py-2.5 bg-slate-900 border border-slate-700 rounded-xl text-xs sm:text-sm text-white placeholder-slate-500 disabled:opacity-60 focus-visible:outline-teal-400"
          />
        </div>

        <div>
          <div className="flex items-center justify-between gap-2 mb-1.5">
            <label htmlFor="manual-notif-message" className="block text-xs font-medium text-slate-300">
              Message <span className="text-teal-400">*</span>
            </label>
            <span
              className={`text-[11px] font-mono ${
                notifMessage.length >= 200 ? 'text-amber-300 font-semibold' : 'text-slate-400'
              }`}
            >
              {notifMessage.length}/200
            </span>
          </div>
          <textarea
            id="manual-notif-message"
            rows={3}
            required
            maxLength={200}
            disabled={sendingNotif || notifConfirming}
            value={notifMessage}
            onChange={(e) => {
              setNotifMessage(e.target.value.slice(0, 200));
              if (notifFeedback) setNotifFeedback(null);
            }}
            placeholder="Write a concise update or announcement for Zoya Android users..."
            className="w-full px-3.5 py-2.5 bg-slate-900 border border-slate-700 rounded-xl text-xs sm:text-sm text-white placeholder-slate-500 disabled:opacity-60 focus-visible:outline-teal-400"
          />
        </div>

        {notifConfirming ? (
          <div className="p-4 rounded-xl bg-slate-900/95 border border-teal-500/40 space-y-3">
            <div className="flex items-center justify-between gap-2 border-b border-slate-800 pb-2">
              <span className="text-xs font-bold text-teal-300 uppercase tracking-wider">
                Confirm Push Notification
              </span>
              <span className="text-[11px] font-mono text-slate-400">Topic: zoya_releases</span>
            </div>

            <div className="space-y-2 text-xs">
              <div className="p-2.5 rounded-lg bg-[#050d12] border border-slate-800">
                <span className="block text-[10px] uppercase tracking-wider text-slate-400 mb-0.5">
                  Title
                </span>
                <p className="font-semibold text-white break-words">{notifTitle.trim()}</p>
              </div>
              <div className="p-2.5 rounded-lg bg-[#050d12] border border-slate-800">
                <span className="block text-[10px] uppercase tracking-wider text-slate-400 mb-0.5">
                  Message
                </span>
                <p className="text-slate-200 whitespace-pre-wrap break-words">{notifMessage.trim()}</p>
              </div>
            </div>

            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5 pt-1">
              <button
                type="button"
                onClick={handleConfirmSendNotification}
                disabled={sendingNotif}
                className="inline-flex items-center justify-center gap-2 px-5 py-2.5 min-h-[42px] rounded-xl font-bold text-xs sm:text-sm text-slate-950 bg-gradient-to-r from-teal-400 to-cyan-400 hover:from-teal-300 hover:to-cyan-300 transition-all cursor-pointer disabled:opacity-50"
              >
                {sendingNotif ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Sending Notification...</span>
                  </>
                ) : (
                  <>
                    <Send className="w-4 h-4" />
                    <span>Confirm &amp; Send Notification</span>
                  </>
                )}
              </button>

              <button
                type="button"
                disabled={sendingNotif}
                onClick={() => setNotifConfirming(false)}
                className="px-4 py-2.5 min-h-[42px] rounded-xl font-semibold text-xs sm:text-sm text-slate-300 hover:text-white bg-slate-800 hover:bg-slate-700 transition-colors cursor-pointer disabled:opacity-50"
              >
                Cancel / Edit
              </button>
            </div>
          </div>
        ) : (
          <div className="pt-1">
            <button
              type="submit"
              disabled={sendingNotif || !notifTitle.trim() || !notifMessage.trim()}
              className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-6 py-3 min-h-[44px] rounded-xl font-bold text-xs sm:text-sm text-slate-950 bg-gradient-to-r from-teal-400 to-cyan-400 hover:from-teal-300 hover:to-cyan-300 transition-all shadow-md active:scale-98 disabled:opacity-40 cursor-pointer focus-visible:outline-teal-400"
            >
              <Send className="w-4 h-4" />
              <span>Send Notification</span>
            </button>
          </div>
        )}
      </form>
    </section>
  );

  return (
    <div className="space-y-6 text-left">
      {/* Navigation Sub-Tabs */}
      <div className="flex flex-wrap items-center gap-2 border-b border-slate-800 pb-3">
        <button
          type="button"
          onClick={() => setActiveTab('upload')}
          className={`flex items-center gap-2 px-3 sm:px-3.5 py-2 min-h-[44px] sm:min-h-[40px] rounded-xl text-xs sm:text-sm font-semibold transition-all cursor-pointer ${
            activeTab === 'upload'
              ? 'bg-teal-500/20 text-teal-300 border border-teal-500/40'
              : 'text-slate-400 hover:text-white hover:bg-slate-800/60'
          }`}
        >
          <Upload className="w-4 h-4 shrink-0" />
          <span>Publish New APK</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('licenses')}
          className={`flex items-center gap-2 px-3 sm:px-3.5 py-2 min-h-[44px] sm:min-h-[40px] rounded-xl text-xs sm:text-sm font-semibold transition-all cursor-pointer ${
            activeTab === 'licenses'
              ? 'bg-teal-500/20 text-teal-300 border border-teal-500/40'
              : 'text-slate-400 hover:text-white hover:bg-slate-800/60'
          }`}
        >
          <Key className="w-4 h-4 shrink-0" />
          <span>License Management</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('notify')}
          className={`flex items-center gap-2 px-3 sm:px-3.5 py-2 min-h-[44px] sm:min-h-[40px] rounded-xl text-xs sm:text-sm font-semibold transition-all cursor-pointer ${
            activeTab === 'notify'
              ? 'bg-teal-500/20 text-teal-300 border border-teal-500/40'
              : 'text-slate-400 hover:text-white hover:bg-slate-800/60'
          }`}
        >
          <Bell className="w-4 h-4 shrink-0" />
          <span>Send Notification</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('history')}
          className={`flex items-center gap-2 px-3 sm:px-3.5 py-2 min-h-[44px] sm:min-h-[40px] rounded-xl text-xs sm:text-sm font-semibold transition-all cursor-pointer ${
            activeTab === 'history'
              ? 'bg-teal-500/20 text-teal-300 border border-teal-500/40'
              : 'text-slate-400 hover:text-white hover:bg-slate-800/60'
          }`}
        >
          <Layers className="w-4 h-4 shrink-0" />
          <span>Release History ({releases.length})</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('storage-config')}
          className={`flex items-center gap-2 px-3 sm:px-3.5 py-2 min-h-[44px] sm:min-h-[40px] rounded-xl text-xs sm:text-sm font-semibold transition-all cursor-pointer ${
            activeTab === 'storage-config'
              ? 'bg-teal-500/20 text-teal-300 border border-teal-500/40'
              : 'text-slate-400 hover:text-white hover:bg-slate-800/60'
          }`}
        >
          <Server className="w-4 h-4 shrink-0" />
          <span>Cloud Storage &amp; Config</span>
        </button>
      </div>

      {/* TAB: LICENSE MANAGEMENT */}
      {activeTab === 'licenses' && (
        <LicenseManager token={token} onUnauthorized={onUnauthorized} />
      )}

      {/* TAB 1: UPLOAD & PUBLISH NEW RELEASE */}
      {activeTab === 'upload' && (
        <div className="space-y-6">
          {/* Active Public Release Status Card */}
          <div className="p-4 rounded-xl bg-[#040c10] border border-teal-950/80 flex flex-col gap-3 text-xs">
            <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div className="w-2.5 h-2.5 rounded-full bg-teal-400" />
                <span className="text-slate-400">Current Live Release:</span>
                <strong className="text-white font-mono">
                  {latestPublished
                    ? `${latestPublished.versionName} (versionCode: ${latestPublished.versionCode})`
                    : 'None published yet'}
                </strong>
              </div>

              <div className="flex flex-wrap items-center gap-2.5">
                {latestPublished && (
                  <div className="text-slate-400 flex flex-wrap items-center gap-2">
                    <span>Size: {latestPublished.fileSizeFormatted}</span>
                    <span>·</span>
                    <span>Published: {latestPublished.releaseDate}</span>
                  </div>
                )}
                <button
                  type="button"
                  onClick={handleTestGitHubConnection}
                  disabled={ghTesting}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[44px] sm:min-h-[36px] rounded-lg bg-slate-900 hover:bg-slate-800 border border-teal-500/30 text-teal-300 font-semibold text-[11px] transition-colors disabled:opacity-50 cursor-pointer"
                >
                  {ghTesting ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      <span>Testing GitHub...</span>
                    </>
                  ) : (
                    <>
                      <Server className="w-3.5 h-3.5" />
                      <span>Test GitHub (Read-Only)</span>
                    </>
                  )}
                </button>
              </div>
            </div>

            {ghTestResult && (
              <div
                className={`p-3 rounded-lg border text-[11px] space-y-1.5 ${
                  ghTestResult.pass
                    ? 'bg-emerald-950/40 border-emerald-500/40 text-emerald-200'
                    : 'bg-rose-950/40 border-rose-500/40 text-rose-200'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 font-bold">
                    {ghTestResult.pass ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                    ) : (
                      <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
                    )}
                    <span>
                      GitHub Releases Read-Only Test: {ghTestResult.status}
                    </span>
                  </div>
                  <span className="font-mono text-[10px] opacity-80">
                    {ghTestResult.owner}/{ghTestResult.repo}
                    {ghTestResult.visibility ? ` (${ghTestResult.visibility})` : ''}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-3 font-mono text-[10px] pt-0.5">
                  <span>
                    Connection:{' '}
                    <strong className={ghTestResult.repoAccessible ? 'text-emerald-300' : 'text-rose-300'}>
                      {ghTestResult.repoAccessible ? 'PASS' : 'FAIL'}
                    </strong>
                  </span>
                  <span>
                    Contents Read:{' '}
                    <strong className={ghTestResult.contentsRead ? 'text-emerald-300' : 'text-rose-300'}>
                      {ghTestResult.contentsRead ? 'PASS' : 'FAIL'}
                    </strong>
                  </span>
                  <span>
                    Contents Write:{' '}
                    <strong className={ghTestResult.contentsWrite ? 'text-emerald-300' : 'text-rose-300'}>
                      {ghTestResult.contentsWrite ? 'PASS' : 'FAIL'}
                    </strong>
                  </span>
                  <span>
                    Releases API:{' '}
                    <strong className={ghTestResult.releasesEndpointAccessible ? 'text-emerald-300' : 'text-rose-300'}>
                      {ghTestResult.releasesEndpointAccessible ? 'PASS' : 'FAIL'}
                    </strong>
                  </span>
                </div>
                <p className="text-[11px] opacity-90 leading-relaxed">{ghTestResult.reason}</p>
              </div>
            )}
          </div>

          {latestPublished && latestPublished.binaryVerified === false && (
            <div className="p-4 rounded-xl bg-amber-950/40 border border-amber-500/40 text-amber-200 text-xs sm:text-sm flex items-start gap-3">
              <AlertTriangle className="w-5 h-5 text-amber-400 shrink-0 mt-0.5" />
              <div>
                <strong className="block text-amber-300 mb-0.5">
                  Action Required: Re-upload APK Binary for {latestPublished.versionName}
                </strong>
                <span>
                  The metadata for <code>{latestPublished.fileName}</code> exists in Firestore, but its APK binary is missing. Please upload a valid APK below and publish.
                </span>
              </div>
            </div>
          )}

          {publishMessage && (
            <div
              className={`p-4 rounded-xl text-xs sm:text-sm flex items-start gap-3 ${
                publishMessage.type === 'success'
                  ? 'bg-teal-950/40 border border-teal-500/40 text-teal-200'
                  : publishMessage.type === 'warning'
                  ? 'bg-amber-950/40 border border-amber-500/40 text-amber-200'
                  : 'bg-red-950/40 border border-red-500/40 text-red-200'
              }`}
            >
              {publishMessage.type === 'success' ? (
                <CheckCircle2 className="w-5 h-5 text-teal-400 shrink-0 mt-0.5" />
              ) : (
                <AlertTriangle className="w-5 h-5 text-amber-400 shrink-0 mt-0.5" />
              )}
              <span>{publishMessage.text}</span>
            </div>
          )}

          {/* STEP 1: APK Selection, Automatic Metadata Extraction & Draft Upload */}
          <div className="p-4 sm:p-6 rounded-2xl bg-[#071319] border border-teal-500/30 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="w-6 h-6 rounded-full bg-teal-950 border border-teal-500/40 text-teal-300 flex items-center justify-center font-mono text-xs font-bold shrink-0">
                  1
                </span>
                <h4 className="text-sm sm:text-base font-bold text-white">
                  Select Zoya APK (Auto-Detects Release Info)
                </h4>
              </div>
              <span className="text-xs text-slate-400">Package: {OFFICIAL_ZOYA_PACKAGE}</span>
            </div>

            <div
              onClick={() => !uploading && !inspectingApk && fileInputRef.current?.click()}
              className={`border-2 border-dashed rounded-xl p-5 sm:p-7 text-center transition-colors bg-slate-900/40 ${
                uploading || inspectingApk
                  ? 'border-slate-800 opacity-60 cursor-not-allowed'
                  : 'border-slate-700 hover:border-teal-400/60 cursor-pointer'
              }`}
            >
              <input
                ref={fileInputRef}
                type="file"
                accept=".apk,application/vnd.android.package-archive"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0] || null;
                  handleFileSelection(file);
                }}
              />
              <Upload className="w-7 h-7 text-teal-400 mx-auto mb-2" />
              <p className="text-xs sm:text-sm font-medium text-slate-200 break-all">
                {selectedFile ? selectedFile.name : 'Tap to select Zoya Android APK file'}
              </p>
              <p className="text-[11px] text-slate-500 mt-1">
                Automatically extracts Version Name, Version Code, SDK levels, and File Size from <code className="text-teal-400">AndroidManifest.xml</code>
              </p>
            </div>

            {/* Loading state while parsing APK binary */}
            {inspectingApk && (
              <div className="p-4 rounded-xl bg-slate-900/90 border border-teal-500/30 flex items-center gap-3 text-xs text-teal-200">
                <Loader2 className="w-4 h-4 text-teal-400 animate-spin shrink-0" />
                <span>Inspecting APK archive &amp; extracting embedded AndroidManifest.xml metadata...</span>
              </div>
            )}

            {/* Validation / Parsing Error */}
            {validationError && (
              <div className="p-4 rounded-xl bg-red-950/40 border border-red-500/40 text-xs text-red-200 flex items-start gap-2.5">
                <AlertCircle className="w-4 h-4 shrink-0 text-red-400 mt-0.5" />
                <div className="space-y-1">
                  <strong className="block text-red-300 font-semibold">APK Validation Failed</strong>
                  <p className="leading-relaxed">{validationError}</p>
                </div>
              </div>
            )}

            {/* Extracted APK Metadata Preview Card */}
            {previewMeta && (
              <div className="p-4 sm:p-5 rounded-xl bg-slate-900/90 border border-slate-800 space-y-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-2.5">
                  <div className="flex items-center gap-2">
                    <Cpu className="w-4 h-4 text-teal-400" />
                    <span className="text-xs font-bold text-white uppercase tracking-wider">
                      Extracted APK Metadata Preview
                    </span>
                  </div>
                  {uploadedDraft ? (
                    <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md bg-teal-500/20 border border-teal-500/40 text-teal-300 text-[11px] font-semibold">
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      Draft Staged on Server
                    </span>
                  ) : !validationError ? (
                    <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md bg-cyan-500/15 border border-cyan-500/30 text-cyan-300 text-[11px] font-semibold">
                      <PackageCheck className="w-3.5 h-3.5" />
                      Valid Zoya APK
                    </span>
                  ) : null}
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-xs">
                  <div className="p-2.5 rounded-lg bg-[#050d12] border border-slate-800/80">
                    <span className="block text-[11px] text-slate-400 mb-0.5">Version Name</span>
                    <strong className="font-mono text-sm text-white">{previewMeta.versionName}</strong>
                  </div>

                  <div className="p-2.5 rounded-lg bg-[#050d12] border border-slate-800/80">
                    <span className="block text-[11px] text-slate-400 mb-0.5">Version Code</span>
                    <strong className="font-mono text-sm text-teal-300">{previewMeta.versionCode}</strong>
                    {latestPublished && (
                      <span className="block text-[10px] text-slate-500 mt-0.5">
                        Previous live: {latestPublished.versionCode}
                      </span>
                    )}
                  </div>

                  <div className="p-2.5 rounded-lg bg-[#050d12] border border-slate-800/80 col-span-2 sm:col-span-1">
                    <span className="block text-[11px] text-slate-400 mb-0.5">APK File Size</span>
                    <strong className="font-mono text-sm text-white">{previewMeta.fileSizeFormatted}</strong>
                    <span className="block text-[10px] text-slate-500 mt-0.5">
                      {previewMeta.fileSize.toLocaleString()} bytes
                    </span>
                  </div>

                  <div className="p-2.5 rounded-lg bg-[#050d12] border border-slate-800/80 col-span-2 sm:col-span-1">
                    <span className="block text-[11px] text-slate-400 mb-0.5">Package Name</span>
                    <strong
                      className={`font-mono text-xs break-all ${
                        previewMeta.packageName === OFFICIAL_ZOYA_PACKAGE ? 'text-teal-300' : 'text-red-400'
                      }`}
                    >
                      {previewMeta.packageName}
                    </strong>
                  </div>

                  <div className="p-2.5 rounded-lg bg-[#050d12] border border-slate-800/80">
                    <span className="block text-[11px] text-slate-400 mb-0.5">Minimum SDK</span>
                    <strong className="font-mono text-xs text-white">
                      {previewMeta.minSdkVersion ? `API ${previewMeta.minSdkVersion}` : 'Not specified'}
                    </strong>
                    <span className="block text-[10px] text-slate-500 mt-0.5">{previewMeta.minAndroidVersion}</span>
                  </div>

                  <div className="p-2.5 rounded-lg bg-[#050d12] border border-slate-800/80">
                    <span className="block text-[11px] text-slate-400 mb-0.5">Target SDK</span>
                    <strong className="font-mono text-xs text-white">
                      {previewMeta.targetSdkVersion ? `API ${previewMeta.targetSdkVersion}` : 'Not specified'}
                    </strong>
                    {previewMeta.targetAndroidVersion && (
                      <span className="block text-[10px] text-slate-500 mt-0.5">
                        {previewMeta.targetAndroidVersion}
                      </span>
                    )}
                  </div>
                </div>

                <div className="p-2.5 rounded-lg bg-[#050d12] border border-slate-800/80 text-[11px] flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 truncate">
                    <ShieldCheck className="w-3.5 h-3.5 text-teal-400 shrink-0" />
                    <span className="text-slate-400">Package Integrity:</span>
                    <strong className="font-semibold text-teal-300">Cryptographically Verified</strong>
                  </div>
                  <div className="flex items-center gap-1.5 text-slate-400 shrink-0">
                    <Clock className="w-3.5 h-3.5 text-teal-400" />
                    <span>Release Date: Set by server on publish</span>
                  </div>
                </div>

                {/* Upload Draft Action Button (Step 1 completion) */}
                {!uploadedDraft && !validationError && (
                  <div className="pt-1 flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
                    <span className="text-xs text-slate-400">
                      {uploadedChunkCount > 0 && uploadedChunkCount < totalChunkCount
                        ? `${uploadedChunkCount} of ${totalChunkCount} chunks already uploaded. Resume to finish remaining chunks.`
                        : 'Metadata verified. Upload the APK binary to stage a release draft.'}
                    </span>
                    <button
                      type="button"
                      onClick={handleUploadApk}
                      disabled={uploading}
                      className="px-5 py-2.5 min-h-[42px] bg-teal-400 hover:bg-teal-300 text-slate-950 font-bold text-xs sm:text-sm rounded-xl transition-all cursor-pointer disabled:opacity-50 shrink-0"
                    >
                      {uploading
                        ? `Uploading Draft (${uploadProgress}%)...`
                        : uploadedChunkCount > 0 && uploadedChunkCount < totalChunkCount
                        ? `Resume Upload (${uploadedChunkCount}/${totalChunkCount} chunks)`
                        : uploadError
                        ? 'Retry Upload & Stage Draft APK'
                        : 'Upload & Stage Draft APK'}
                    </button>
                  </div>
                )}
              </div>
            )}

            {uploading && (
              <div className="space-y-1.5">
                <div className="flex justify-between gap-2 text-xs text-slate-400">
                  <span>
                    {uploadStatusText ||
                      'Uploading APK chunks & verifying AndroidManifest.xml on server...'}
                  </span>
                  <span className="font-mono font-bold text-teal-300 shrink-0">{uploadProgress}%</span>
                </div>
                <div className="w-full h-2 rounded-full bg-slate-800 overflow-hidden">
                  <div
                    className="h-full bg-gradient-to-r from-teal-400 to-cyan-400 transition-all duration-150"
                    style={{ width: `${uploadProgress}%` }}
                  />
                </div>
              </div>
            )}

            {uploadError && (
              <div className="p-3.5 rounded-xl bg-red-950/40 border border-red-500/40 text-xs text-red-300 flex items-start gap-2.5">
                <AlertCircle className="w-4 h-4 shrink-0 text-red-400 mt-0.5" />
                <div className="space-y-1 flex-1">
                  <span className="block leading-relaxed">{uploadError}</span>
                </div>
              </div>
            )}
          </div>

          {/* STEP 2: Release Notes & Publish Action (Simplified Form) */}
          <form onSubmit={handlePublish} className="p-4 sm:p-6 rounded-2xl bg-[#071319] border border-teal-500/30 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1">
              <div className="flex items-center gap-2">
                <span className="w-6 h-6 rounded-full bg-teal-950 border border-teal-500/40 text-teal-300 flex items-center justify-center font-mono text-xs font-bold shrink-0">
                  2
                </span>
                <h4 className="text-sm sm:text-base font-bold text-white">Release Notes &amp; Publish</h4>
              </div>
              <span className="text-xs text-slate-400">
                {uploadedDraft
                  ? `Staged: ${uploadedDraft.versionName} (code ${uploadedDraft.versionCode})`
                  : 'Complete Step 1 draft upload first'}
              </span>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">
                Release Notes / Changelog (Optional)
              </label>
              <textarea
                rows={3}
                disabled={!uploadedDraft || publishing}
                value={releaseNotes}
                onChange={(e) => setReleaseNotes(e.target.value)}
                placeholder="Summarize what changed in this Zoya update (e.g., voice recognition improvements, faster wake-word response, bug fixes)..."
                className="w-full px-3.5 py-2.5 bg-slate-900 border border-slate-700 rounded-xl text-xs sm:text-sm text-white placeholder-slate-500 disabled:opacity-50 focus-visible:outline-teal-400"
              />
            </div>

            <div className="p-3.5 rounded-xl bg-slate-900/80 border border-slate-800 text-[11px] text-slate-400 flex items-start gap-2.5">
              <ShieldCheck className="w-4 h-4 text-cyan-400 shrink-0 mt-0.5" />
              <span>
                <strong>Automatic Server Timestamp &amp; Verification:</strong> Publishing promotes the staged draft to live status, records the official server timestamp as the release date, updates <code className="text-teal-300">/api/releases/manifest</code>, and sends an FCM update notification.
              </span>
            </div>

            <div className="pt-1">
              <button
                type="submit"
                disabled={!uploadedDraft || publishing}
                className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-7 py-3 min-h-[44px] rounded-xl font-bold text-xs sm:text-sm text-slate-950 bg-gradient-to-r from-teal-400 to-cyan-400 hover:from-teal-300 hover:to-cyan-300 transition-all shadow-md active:scale-98 disabled:opacity-40 cursor-pointer focus-visible:outline-teal-400"
              >
                {publishing
                  ? 'Publishing Release...'
                  : uploadedDraft
                  ? `Publish Zoya ${uploadedDraft.versionName} (Code ${uploadedDraft.versionCode})`
                  : 'Publish Official Zoya Release'}
              </button>
            </div>
          </form>

          {/* Manual Push Notification Section */}
          {renderSendNotificationSection()}
        </div>
      )}

      {/* TAB: SEND MANUAL NOTIFICATION */}
      {activeTab === 'notify' && renderSendNotificationSection()}

      {/* TAB 2: RELEASE HISTORY */}
      {activeTab === 'history' && (
        <div className="space-y-4">
          <div className="flex items-center justify-between gap-2 pb-2">
            <h4 className="text-sm font-bold text-white">All Stored Releases &amp; Drafts</h4>
            <button
              type="button"
              onClick={fetchReleases}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 min-h-[44px] sm:min-h-[36px] text-xs text-teal-400 hover:text-teal-300 cursor-pointer shrink-0"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingReleases ? 'animate-spin' : ''}`} />
              <span>Refresh</span>
            </button>
          </div>

          {migrationSuccess && (
            <div className="p-3.5 rounded-xl bg-teal-950/40 border border-teal-500/40 text-teal-200 text-xs flex items-start gap-2.5">
              <CheckCircle2 className="w-4 h-4 text-teal-400 shrink-0 mt-0.5" />
              <span>{migrationSuccess}</span>
            </div>
          )}

          {releases.length === 0 ? (
            <div className="p-8 text-center bg-[#071319] border border-slate-800 rounded-2xl text-slate-400 text-xs">
              No releases or drafts found in storage. Use the &quot;Publish New APK&quot; tab to upload the first release.
            </div>
          ) : (
            <div className="space-y-3">
              {releases.map((rel) => {
                const legacyNeedsMigration = isLegacyMigrationCandidate(rel);
                const isMigratingThis = migratingReleaseId === rel.id;

                return (
                <div
                  key={rel.id}
                  className="p-4 sm:p-5 rounded-xl bg-[#071319] border border-slate-800 space-y-4 text-xs"
                >
                  <div className="flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
                  <div className="space-y-1.5 min-w-0 w-full">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`px-2 py-0.5 rounded-md text-[10px] font-bold ${
                          rel.isPublished
                            ? 'bg-teal-500/20 text-teal-300 border border-teal-500/40'
                            : 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                        }`}
                      >
                        {rel.isPublished ? 'Published' : 'Draft / Unpublished'}
                      </span>
                      {legacyNeedsMigration && (
                        <span className="px-2 py-0.5 rounded-md text-[10px] font-bold bg-amber-500/15 text-amber-300 border border-amber-500/40">
                          Legacy Firestore Chunks · Needs GitHub Migration
                        </span>
                      )}
                      {rel.storageBackend === 'github' && (
                        <span className="px-2 py-0.5 rounded-md text-[10px] font-bold bg-emerald-500/15 text-emerald-300 border border-emerald-500/40">
                          GitHub Releases{rel.githubTagName ? ` (${rel.githubTagName})` : ''}
                        </span>
                      )}
                      <strong className="text-sm font-bold text-white font-mono">
                        {rel.versionName || rel.fileName}
                      </strong>
                      <span className="text-slate-400 font-mono">versionCode: {rel.versionCode}</span>
                      <span className="text-slate-500 font-mono">({rel.applicationId})</span>
                    </div>

                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-slate-400">
                      <span>ID: <code className="text-slate-300 font-mono">{rel.id}</code></span>
                      <span>·</span>
                      <span>Size: {rel.fileSizeFormatted} ({Number(rel.fileSize).toLocaleString()} bytes)</span>
                      <span>·</span>
                      <span>Min OS: {rel.minAndroidVersion}</span>
                      {rel.targetSdkVersion && (
                        <>
                          <span>·</span>
                          <span>Target SDK: API {rel.targetSdkVersion}</span>
                        </>
                      )}
                      <span>·</span>
                      <span>Date: {rel.releaseDate || 'Unpublished draft'}</span>
                    </div>

                    <div className="flex items-center gap-1.5 text-[10px] text-teal-400/90 min-w-0 max-w-full overflow-hidden">
                      <ShieldCheck className="w-3 h-3 text-teal-400 shrink-0" />
                      <span className="truncate">SHA-256: <code className="font-mono">{rel.sha256}</code></span>
                    </div>

                    {rel.releaseNotes && (
                      <p className="text-slate-300 text-xs pt-1 line-clamp-2">{rel.releaseNotes}</p>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0 self-stretch sm:self-end md:self-center">
                    {legacyNeedsMigration && (
                      <button
                        type="button"
                        disabled={migrationUploading}
                        onClick={() => {
                          if (isMigratingThis) {
                            resetMigrationState(null);
                          } else {
                            setMigrationSuccess(null);
                            resetMigrationState(rel.id);
                          }
                        }}
                        className="px-3 py-1.5 min-h-[44px] sm:min-h-[36px] rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-200 font-semibold text-xs transition-colors cursor-pointer disabled:opacity-50"
                      >
                        {isMigratingThis ? 'Close Migration' : 'Migrate to GitHub Releases'}
                      </button>
                    )}

                    {!rel.isPublished && (
                      <button
                        type="button"
                        onClick={() => {
                          setUploadedDraft(rel);
                          setReleaseNotes(rel.releaseNotes || '');
                          setActiveTab('upload');
                        }}
                        className="px-3 py-1.5 min-h-[44px] sm:min-h-[36px] rounded-lg bg-teal-500/20 hover:bg-teal-500/30 border border-teal-500/40 text-teal-300 font-semibold text-xs transition-colors cursor-pointer"
                      >
                        Select Draft
                      </button>
                    )}

                    {rel.isPublished && (
                      <a
                        href={rel.downloadUrl}
                        download
                        className="p-2 min-h-[44px] min-w-[44px] sm:min-h-[36px] sm:min-w-[36px] flex items-center justify-center rounded-lg bg-slate-800 hover:bg-slate-700 text-teal-400 transition-colors"
                        title="Download this APK"
                      >
                        <Download className="w-4 h-4" />
                      </a>
                    )}

                    {confirmDeleteId === rel.id ? (
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={deletingId === rel.id}
                          onClick={() => handleDeleteRelease(rel.id)}
                          className="px-3 py-1.5 min-h-[44px] sm:min-h-[36px] rounded-lg bg-red-600 hover:bg-red-500 text-white font-bold text-xs cursor-pointer disabled:opacity-50"
                        >
                          {deletingId === rel.id ? 'Deleting...' : 'Confirm'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
                          className="px-3 py-1.5 min-h-[44px] sm:min-h-[36px] rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs cursor-pointer"
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(rel.id)}
                        className="p-2 min-h-[44px] min-w-[44px] sm:min-h-[36px] sm:min-w-[36px] flex items-center justify-center rounded-lg bg-red-950/40 hover:bg-red-900/60 border border-red-500/30 text-red-400 transition-colors cursor-pointer"
                        title="Delete release and remove APK binary"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                  </div>

                  {isMigratingThis && (
                    <div className="p-4 rounded-xl bg-slate-900/90 border border-amber-500/30 space-y-3">
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-slate-800 pb-2">
                        <strong className="text-amber-300 text-xs uppercase tracking-wider">
                          In-Place GitHub Releases Migration · {rel.versionName} (Build {rel.versionCode})
                        </strong>
                        <span className="font-mono text-[11px] text-slate-400">
                          Preserves ID: {rel.id}
                        </span>
                      </div>

                      <p className="text-[11px] text-slate-300 leading-relaxed">
                        Select the recovered original APK matching{' '}
                        <code className="text-teal-300">{rel.fileName}</code> ({Number(rel.fileSize).toLocaleString()} bytes).
                        Release ID, version, checksum, publication date, and license compatibility remain unchanged.
                      </p>

                      <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
                        <input
                          ref={migrationFileInputRef}
                          type="file"
                          accept=".apk,application/vnd.android.package-archive"
                          disabled={migrationUploading || migrationInspecting}
                          onChange={(e) => {
                            const file = e.target.files?.[0] || null;
                            handleMigrationFileSelect(rel, file);
                          }}
                          className="block w-full text-xs text-slate-300 file:mr-3 file:py-2 file:px-3 file:rounded-lg file:border file:border-teal-500/40 file:text-xs file:font-semibold file:bg-teal-500/15 file:text-teal-300 hover:file:bg-teal-500/25 cursor-pointer"
                        />
                      </div>

                      {migrationInspecting && (
                        <div className="flex items-center gap-2 text-xs text-teal-300">
                          <Loader2 className="w-4 h-4 animate-spin" />
                          <span>Computing SHA-256 and verifying APK manifest...</span>
                        </div>
                      )}

                      {migrationError && (
                        <div className="p-3 rounded-lg bg-red-950/40 border border-red-500/40 text-red-200 text-xs flex items-start gap-2">
                          <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                          <span>{migrationError}</span>
                        </div>
                      )}

                      {migrationMeta && !migrationError && migrationBuffer && (
                        <div className="p-3 rounded-lg bg-emerald-950/30 border border-emerald-500/40 text-emerald-200 space-y-2 text-[11px]">
                          <div className="flex items-center gap-2 font-bold text-emerald-300">
                            <CheckCircle2 className="w-4 h-4 shrink-0" />
                            <span>Exact Original APK Verified — Ready to Migrate</span>
                          </div>
                          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 font-mono text-[10px]">
                            <div>Version: {migrationMeta.versionName} (code {migrationMeta.versionCode})</div>
                            <div>Size: {migrationMeta.fileSize.toLocaleString()} bytes</div>
                            <div className="truncate">SHA-256: {migrationMeta.sha256}</div>
                          </div>
                          <div className="pt-1 flex items-center gap-2">
                            <button
                              type="button"
                              disabled={migrationUploading}
                              onClick={() => handleMigrateLegacyRelease(rel)}
                              className="px-4 py-2.5 min-h-[44px] sm:min-h-[38px] rounded-lg bg-teal-400 hover:bg-teal-300 text-slate-950 font-bold text-xs cursor-pointer disabled:opacity-50"
                            >
                              {migrationUploading
                                ? `Migrating (${migrationProgress}%)...`
                                : 'Upload & Migrate to GitHub Releases'}
                            </button>
                          </div>
                        </div>
                      )}

                      {migrationUploading && (
                        <div className="space-y-1">
                          <div className="flex justify-between text-[11px] text-slate-300">
                            <span>{migrationStatusText}</span>
                            <span className="font-mono font-bold text-teal-300">{migrationProgress}%</span>
                          </div>
                          <div className="w-full h-2 rounded-full bg-slate-800 overflow-hidden">
                            <div
                              className="h-full bg-gradient-to-r from-teal-400 to-cyan-400 transition-all duration-150"
                              style={{ width: `${migrationProgress}%` }}
                            />
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* TAB 3: CLOUD STORAGE & CONFIGURATION GUIDE */}
      {activeTab === 'storage-config' && (
        <div className="p-4 sm:p-6 rounded-2xl bg-[#071319] border border-teal-500/30 space-y-4 text-xs text-slate-300">
          <div className="flex items-center gap-2 text-white font-bold text-sm pb-2 border-b border-slate-800">
            <Server className="w-4 h-4 text-teal-400 shrink-0" />
            <span>Persistent Cloud Object Storage &amp; Cloudflare Workers Deployment</span>
          </div>

          <p className="leading-relaxed">
            The Zoya release distribution engine stores published Android APK files and release records in Cloud Firestore (<code className="text-teal-300">releases</code> and <code className="text-teal-300">apk_chunks</code>) with local backup at <code className="text-teal-300">.data/releases.json</code>.
          </p>

          <div className="pt-2">
            <h5 className="font-bold text-white text-xs mb-1">Public Update Manifest URL</h5>
            <p className="text-slate-400 mb-2">The public update manifest is served directly at:</p>
            <div className="flex items-center gap-2 p-2.5 rounded-lg bg-slate-900 border border-slate-800 font-mono text-[11px] text-teal-300">
              <span className="truncate">/api/releases/manifest</span>
              <a
                href="/api/releases/manifest"
                target="_blank"
                rel="noopener noreferrer"
                className="ml-auto inline-flex items-center gap-1 px-2 py-1 min-h-[36px] text-slate-400 hover:text-white shrink-0"
              >
                <span>Open</span>
                <ExternalLink className="w-3 h-3" />
              </a>
            </div>
          </div>

          <div className="pt-3 border-t border-slate-800/80 space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <h5 className="font-bold text-white text-xs">GitHub Releases Storage Verification (Read-Only)</h5>
                <p className="text-slate-400 text-[11px]">
                  Verify GitHub API access and Contents Read/Write permission using your authenticated Admin session. No release or APK is created.
                </p>
              </div>
              <button
                type="button"
                onClick={handleTestGitHubConnection}
                disabled={ghTesting}
                className="inline-flex items-center justify-center gap-1.5 px-3 py-2 min-h-[44px] sm:min-h-[38px] rounded-lg bg-teal-500/15 hover:bg-teal-500/25 border border-teal-500/40 text-teal-300 font-semibold text-xs transition-colors disabled:opacity-50 shrink-0 cursor-pointer"
              >
                {ghTesting ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>Verifying...</span>
                  </>
                ) : (
                  <>
                    <Server className="w-3.5 h-3.5" />
                    <span>Verify GitHub Connection</span>
                  </>
                )}
              </button>
            </div>

            {ghTestResult && (
              <div
                className={`p-3.5 rounded-xl border text-xs space-y-2 ${
                  ghTestResult.pass
                    ? 'bg-emerald-950/40 border-emerald-500/40 text-emerald-200'
                    : 'bg-rose-950/40 border-rose-500/40 text-rose-200'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 font-bold">
                    {ghTestResult.pass ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                    ) : (
                      <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
                    )}
                    <span>Status: {ghTestResult.status}</span>
                  </div>
                  <span className="font-mono text-[11px]">
                    Repository: {ghTestResult.owner}/{ghTestResult.repo}
                    {ghTestResult.visibility ? ` (${ghTestResult.visibility})` : ''}
                  </span>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-1 font-mono text-[11px]">
                  <div className="p-2 rounded bg-black/30 border border-white/5">
                    <span className="block text-[10px] text-slate-400">GitHub Connection</span>
                    <strong className={ghTestResult.repoAccessible ? 'text-emerald-300' : 'text-rose-300'}>
                      {ghTestResult.repoAccessible ? 'PASS' : 'FAIL'}
                    </strong>
                  </div>
                  <div className="p-2 rounded bg-black/30 border border-white/5">
                    <span className="block text-[10px] text-slate-400">Contents Read</span>
                    <strong className={ghTestResult.contentsRead ? 'text-emerald-300' : 'text-rose-300'}>
                      {ghTestResult.contentsRead ? 'PASS' : 'FAIL'}
                    </strong>
                  </div>
                  <div className="p-2 rounded bg-black/30 border border-white/5">
                    <span className="block text-[10px] text-slate-400">Contents Write</span>
                    <strong className={ghTestResult.contentsWrite ? 'text-emerald-300' : 'text-rose-300'}>
                      {ghTestResult.contentsWrite ? 'PASS' : 'FAIL'}
                    </strong>
                  </div>
                  <div className="p-2 rounded bg-black/30 border border-white/5">
                    <span className="block text-[10px] text-slate-400">Releases API</span>
                    <strong className={ghTestResult.releasesEndpointAccessible ? 'text-emerald-300' : 'text-rose-300'}>
                      {ghTestResult.releasesEndpointAccessible ? 'PASS' : 'FAIL'}
                    </strong>
                  </div>
                </div>

                <p className="text-[11px] leading-relaxed opacity-90">{ghTestResult.reason}</p>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
