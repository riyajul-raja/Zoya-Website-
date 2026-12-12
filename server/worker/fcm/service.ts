/**
 * Cloudflare Worker Firebase Cloud Messaging (FCM) HTTP v1 service.
 * Uses WebCrypto RS256 OAuth2 via `GoogleOAuthTokenProvider` (`firebase.messaging` scope)
 * and `WorkerFirestoreAdapter` for `/fcm_devices` & `/fcm_notifications`.
 */

import { randomBase64Url, sha256Hex } from '../auth/crypto';
import type { WorkerFirestoreAdapter } from '../firestore/adapter';
import {
  type FetchLike,
  GoogleOAuthTokenProvider,
  TARGET_FIREBASE_PROJECT_ID,
  getSharedGoogleOAuthTokenProvider,
  resolveWorkerServiceAccountCredentials,
} from '../firestore/auth';
import type { WorkerEnv, WorkerR2Bucket } from '../types';
import {
  type ReleaseMetadata,
  resolveReleaseBinaryVerified,
} from '../releases/storage';

export const DEFAULT_FCM_TOPIC = 'zoya_releases';
export const DEFAULT_PRODUCTION_SITE_URL = 'https://zoyalive.vercel.app';
export const FCM_DEVICES_COUNT_CACHE_TTL_MS = 60_000;
export const MAX_MANUAL_TITLE_LENGTH = 60;
export const MAX_MANUAL_MESSAGE_LENGTH = 200;
export const MAX_FCM_DEVICE_BATCH_SIZE = 15; // Safe Free-tier ceiling (<=15 FCM + 1 commit + 1 OAuth + 1 read = <=18 subrequests)
export const FCM_INFLIGHT_LEASE_TTL_MS = 30 * 1000;
const MANUAL_DEDUP_WINDOW_MS = 60 * 1000;
const FCM_OAUTH_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';

export interface FcmSendResult {
  sent: boolean;
  alreadySent?: boolean;
  skipped?: boolean;
  configured: boolean;
  idempotencyKey: string;
  topic: string;
  projectId: string;
  messageId?: string;
  devicesTargeted?: number;
  devicesSucceeded?: number;
  sentAt?: string;
  reason?: string;
  title: string;
  body: string;
  data: Record<string, string>;
}

export type LicenseFcmEventType = 'license_unbound' | 'license_revoked';

export interface LicenseFcmNotificationParams {
  fcmToken: string | null | undefined;
  deviceId: string | null | undefined;
  eventId?: string;
  eventType: LicenseFcmEventType;
  licenseId: string;
  maskedKey: string;
  bindingVersion: number;
  initiatedBy: 'admin' | 'user';
  timestamp: string;
}

export interface LicenseFcmNotificationResult {
  attempted: boolean;
  acceptedByFcm: boolean;
  skipped?: boolean;
  configured: boolean;
  eventType: LicenseFcmEventType;
  eventId?: string;
  messageId?: string;
  staleTokenRemoved?: boolean;
  errorCode?: string;
  reason?: string;
}

export interface LicenseFcmTransportPayload {
  token: string;
  data: Record<string, string>;
  collapseKey: string;
  eventType: LicenseFcmEventType;
}

export type LicenseFcmTestSender = (
  payload: LicenseFcmTransportPayload
) => Promise<{ ok: boolean; messageId?: string; errorCode?: string; errorMessage?: string }>;

export interface WorkerFcmServiceDeps {
  firestore: WorkerFirestoreAdapter | null;
  env: Partial<WorkerEnv>;
  /** Inject ONLY in tests; omit in production so isolate-scoped OAuth token caching stays active. */
  fetchFn?: FetchLike;
  nowMsFn?: () => number;
  licenseFcmTestSender?: LicenseFcmTestSender | null;
  r2Bucket?: WorkerR2Bucket | null;
}

let fcmDevicesCountCache: { count: number; cachedAt: number } | null = null;
// Scoped provider cache per injected fetchFn so tests injecting a single fetch mock also exercise
// OAuth token caching & concurrent refresh deduplication while keeping distinct test mocks isolated.
let customFetchProviderCache = new WeakMap<FetchLike, Map<string, GoogleOAuthTokenProvider>>();

export function clearWorkerFcmCachesForTests(): void {
  fcmDevicesCountCache = null;
  customFetchProviderCache = new WeakMap<FetchLike, Map<string, GoogleOAuthTokenProvider>>();
}

export function getPublicSiteOrigin(env: Partial<WorkerEnv>): string {
  const envUrl = String(env.PUBLIC_SITE_URL || DEFAULT_PRODUCTION_SITE_URL).trim();
  if (envUrl.startsWith('http://') || envUrl.startsWith('https://')) {
    return envUrl.replace(/\/+$/, '');
  }
  return DEFAULT_PRODUCTION_SITE_URL;
}

export function getFcmTopic(env: Partial<WorkerEnv>): string {
  const custom = String(env.FCM_RELEASE_TOPIC || '').trim();
  return custom || DEFAULT_FCM_TOPIC;
}

/**
 * Staging safety guard: prevents a Cloudflare staging Worker (`ZOYA_ENVIRONMENT=staging`)
 * from ever broadcasting notifications to the production topic (`zoya_releases`).
 */
export function isStagingProductionTopicBlocked(env: Partial<WorkerEnv>, topic: string): boolean {
  const zoyaEnv = String(env.ZOYA_ENVIRONMENT || '').trim().toLowerCase();
  if (zoyaEnv !== 'staging') {
    return false;
  }
  return topic.trim().toLowerCase() === DEFAULT_FCM_TOPIC.toLowerCase();
}

async function getFcmAccessToken(deps: WorkerFcmServiceDeps): Promise<{
  projectId: string;
  accessToken: string;
} | null> {
  const creds = resolveWorkerServiceAccountCredentials(deps.env, TARGET_FIREBASE_PROJECT_ID);
  if (!creds) {
    return null;
  }

  let provider: GoogleOAuthTokenProvider;
  if (!deps.fetchFn) {
    provider = getSharedGoogleOAuthTokenProvider(creds, FCM_OAUTH_SCOPE);
  } else {
    let scopedMap = customFetchProviderCache.get(deps.fetchFn);
    if (!scopedMap) {
      scopedMap = new Map<string, GoogleOAuthTokenProvider>();
      customFetchProviderCache.set(deps.fetchFn, scopedMap);
    }
    const cacheKey = `${creds.projectId}::${creds.clientEmail}::${FCM_OAUTH_SCOPE}`;
    let cached = scopedMap.get(cacheKey);
    if (!cached) {
      cached = new GoogleOAuthTokenProvider(creds, {
        scope: FCM_OAUTH_SCOPE,
        fetchFn: deps.fetchFn,
        nowMsFn: deps.nowMsFn,
      });
      scopedMap.set(cacheKey, cached);
    }
    provider = cached;
  }

  const accessToken = await provider.getAccessToken();
  return {
    projectId: creds.projectId,
    accessToken,
  };
}

interface FcmClaimResult {
  claimed: boolean;
  leaseToken?: string;
  alreadySent?: boolean;
  inFlight?: boolean;
  messageId?: string;
  sentAt?: string;
}

/**
 * Firestore-backed atomic idempotency & concurrency claim for FCM broadcasts.
 * Prevents duplicate concurrent sends across multiple Cloudflare Worker isolates.
 */
async function claimFcmNotificationSlot(
  firestore: WorkerFirestoreAdapter | null,
  docId: string,
  options: {
    nowMs: number;
    requestId?: string;
    dedupWindowMs?: number;
    payloadMeta: Record<string, unknown>;
  }
): Promise<FcmClaimResult> {
  if (!firestore) {
    return { claimed: true, leaseToken: `fcm_${randomBase64Url(12)}` };
  }

  const leaseToken = `fcm_${randomBase64Url(14)}`;
  const { nowMs, requestId, dedupWindowMs, payloadMeta } = options;

  try {
    return await firestore.runTransaction(async (tx) => {
      const snap = await tx.get('fcm_notifications', docId);
      if (snap.exists && snap.data) {
        const data = snap.data;
        if (data.status === 'sent') {
          if (dedupWindowMs === undefined) {
            return {
              claimed: false,
              alreadySent: true,
              messageId: typeof data.messageId === 'string' ? data.messageId : undefined,
              sentAt: typeof data.sentAt === 'string' ? data.sentAt : undefined,
            };
          }
          const prevSentMs = data.sentAt ? Date.parse(String(data.sentAt)) : 0;
          if (
            (requestId && data.requestId === requestId) ||
            (prevSentMs > 0 && nowMs - prevSentMs < dedupWindowMs)
          ) {
            return {
              claimed: false,
              alreadySent: true,
              messageId: typeof data.messageId === 'string' ? data.messageId : undefined,
              sentAt: typeof data.sentAt === 'string' ? data.sentAt : undefined,
            };
          }
        } else if (data.status === 'in_flight') {
          const leaseExpiresAtMs = Number(data.leaseExpiresAtMs || 0);
          if (Number.isFinite(leaseExpiresAtMs) && leaseExpiresAtMs > nowMs) {
            return {
              claimed: false,
              inFlight: true,
              alreadySent: true,
            };
          }
        }
      }

      tx.set('fcm_notifications', docId, {
        ...payloadMeta,
        status: 'in_flight',
        leaseToken,
        leaseExpiresAtMs: nowMs + FCM_INFLIGHT_LEASE_TTL_MS,
        claimedAt: new Date(nowMs).toISOString(),
      });

      return { claimed: true, leaseToken };
    });
  } catch {
    // Non-fatal fallback if Firestore transaction is temporarily unavailable
    return { claimed: true, leaseToken };
  }
}

async function releaseFcmNotificationSlot(
  firestore: WorkerFirestoreAdapter | null,
  docId: string,
  leaseToken?: string
): Promise<void> {
  if (!firestore || !leaseToken) return;
  try {
    await firestore.runTransaction(async (tx) => {
      const snap = await tx.get('fcm_notifications', docId);
      if (!snap.exists || !snap.data) return;
      if (snap.data.status === 'in_flight' && snap.data.leaseToken === leaseToken) {
        tx.delete?.('fcm_notifications', docId);
      }
    });
  } catch {
    // Ignore cleanup failure; lease will auto-expire after FCM_INFLIGHT_LEASE_TTL_MS
  }
}

export interface BoundedDeviceBatchResult {
  batchSize: number;
  targeted: number;
  succeeded: number;
  failed: number;
  staleRemoved: number;
  remainingSkipped: number;
  subrequestsUsed: number;
}

/**
 * Bounded per-device FCM notification batch helper (strictly capped at `MAX_FCM_DEVICE_BATCH_SIZE = 15`).
 * Performs stale-token cleanup in a SINGLE Firestore `:commit` batch write (1 subrequest instead of N),
 * guaranteeing Cloudflare Workers Free-tier (< 50 subrequests) compliance.
 */
export async function sendBoundedDeviceNotificationBatch(params: {
  devices: Array<{ id: string; token: string }>;
  title: string;
  body: string;
  data: Record<string, string>;
  notificationTag: string;
  collapseKey?: string;
  clickAction?: string;
  deps: WorkerFcmServiceDeps;
}): Promise<BoundedDeviceBatchResult> {
  const validDevices = params.devices
    .map((d) => ({ id: String(d.id || '').trim(), token: String(d.token || '').trim() }))
    .filter((d) => d.id.length > 0 && d.token.length >= 20);

  const batch = validDevices.slice(0, MAX_FCM_DEVICE_BATCH_SIZE);
  const remainingSkipped = Math.max(0, validDevices.length - batch.length);

  if (batch.length === 0) {
    return {
      batchSize: 0,
      targeted: 0,
      succeeded: 0,
      failed: 0,
      staleRemoved: 0,
      remainingSkipped,
      subrequestsUsed: 0,
    };
  }

  const tokenInfo = await getFcmAccessToken(params.deps);
  if (!tokenInfo) {
    return {
      batchSize: batch.length,
      targeted: batch.length,
      succeeded: 0,
      failed: batch.length,
      staleRemoved: 0,
      remainingSkipped,
      subrequestsUsed: 0,
    };
  }

  const fetchFn = params.deps.fetchFn ?? ((...args) => fetch(...args));
  const staleDeviceIds: string[] = [];
  let succeeded = 0;
  let failed = 0;

  await Promise.allSettled(
    batch.map(async (dev) => {
      const res = await sendFcmV1Request(
        fetchFn,
        tokenInfo.projectId,
        tokenInfo.accessToken,
        { token: dev.token },
        params.title,
        params.body,
        params.data,
        params.notificationTag,
        {
          collapseKey: params.collapseKey,
          clickAction: params.clickAction,
        }
      );
      if (res.ok) {
        succeeded += 1;
      } else {
        failed += 1;
        if (isStaleFcmTokenError(res.errorCode, res.errorMessage)) {
          staleDeviceIds.push(dev.id);
        }
      }
    })
  );

  let staleRemoved = 0;
  let cleanupSubrequests = 0;
  if (staleDeviceIds.length > 0 && params.deps.firestore) {
    try {
      if (params.deps.firestore.client && typeof params.deps.firestore.client.commit === 'function') {
        await params.deps.firestore.client.commit(
          staleDeviceIds.map((id) => ({
            type: 'delete' as const,
            collectionName: 'fcm_devices',
            docId: id,
          }))
        );
        cleanupSubrequests = 1;
      } else {
        await Promise.allSettled(
          staleDeviceIds.map((id) => params.deps.firestore!.deleteDocumentById('fcm_devices', id))
        );
        cleanupSubrequests = staleDeviceIds.length;
      }
      staleRemoved = staleDeviceIds.length;
      fcmDevicesCountCache = null;
    } catch {
      // Non-fatal cleanup error
    }
  }

  return {
    batchSize: batch.length,
    targeted: batch.length,
    succeeded,
    failed,
    staleRemoved,
    remainingSkipped,
    subrequestsUsed: batch.length + cleanupSubrequests,
  };
}

export function buildReleaseNotificationContent(
  release: ReleaseMetadata,
  env: Partial<WorkerEnv>,
  nowMs = Date.now()
): {
  title: string;
  body: string;
  data: Record<string, string>;
} {
  const siteOrigin = getPublicSiteOrigin(env);
  const relativeDownload = release.downloadUrl.startsWith('/')
    ? release.downloadUrl
    : `/${release.downloadUrl}`;
  const fullDownloadUrl = release.downloadUrl.startsWith('http')
    ? release.downloadUrl
    : `${siteOrigin}${relativeDownload}`;

  const title = 'Zoya Update Available';
  const body = `Zoya ${release.versionName} is now available and ready to install.`;

  const data: Record<string, string> = {
    type: 'apk_release',
    action: 'OPEN_APP_UPDATE',
    releaseId: String(release.id),
    versionName: String(release.versionName),
    versionCode: String(release.versionCode),
    applicationId: String(release.applicationId || 'com.riyajul.zoya'),
    downloadUrl: fullDownloadUrl,
    manifestUrl: `${siteOrigin}/api/releases/manifest`,
    sha256: String(release.sha256 || ''),
    fileSize: String(release.fileSize || 0),
    fileSizeFormatted: String(release.fileSizeFormatted || ''),
    minAndroidVersion: String(release.minAndroidVersion || 'Android 8.0 (API 26)+'),
    releaseDate: String(release.releaseDate || ''),
    releaseNotes: String(release.releaseNotes || ''),
    publishedAt: String(release.publishedAt || new Date(nowMs).toISOString()),
  };

  return { title, body, data };
}

async function sendFcmV1Request(
  fetchFn: FetchLike,
  projectId: string,
  accessToken: string,
  target: { topic: string } | { token: string },
  title: string,
  body: string,
  data: Record<string, string>,
  notificationTag: string,
  options?: {
    collapseKey?: string;
    clickAction?: string;
  }
): Promise<{ ok: boolean; messageId?: string; errorCode?: string; errorMessage?: string }> {
  const endpoint = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`;
  const collapseKey = options?.collapseKey || 'zoya_release_update';
  const clickAction = options?.clickAction || 'OPEN_APP_UPDATE';

  const fcmPayload = {
    message: {
      ...target,
      notification: {
        title,
        body,
      },
      data,
      android: {
        priority: 'HIGH',
        collapse_key: collapseKey,
        ttl: '604800s',
        notification: {
          title,
          body,
          channel_id: 'zoya_updates',
          tag: notificationTag,
          click_action: clickAction,
          default_sound: true,
          default_vibrate_timings: true,
        },
      },
    },
  };

  const res = await fetchFn(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(fcmPayload),
  });

  const rawText = await res.text();
  let parsed: any = {};
  try {
    parsed = rawText ? JSON.parse(rawText) : {};
  } catch {
    // Ignore parse error on non-JSON error body
  }

  if (res.ok && parsed.name) {
    return { ok: true, messageId: String(parsed.name) };
  }

  const errorCode =
    parsed?.error?.details?.[0]?.errorCode ||
    parsed?.error?.status ||
    String(res.status);
  const errorMessage = parsed?.error?.message || `FCM HTTP v1 error (${res.status})`;

  return { ok: false, errorCode, errorMessage };
}

export async function registerFcmDeviceToken(
  firestore: WorkerFirestoreAdapter | null,
  params: {
    token: string;
    platform?: string;
    applicationId?: string;
    appVersion?: string;
    versionCode?: number;
  },
  nowMs = Date.now()
): Promise<{ deviceId: string }> {
  if (!firestore) {
    throw new Error('Persistent storage (Cloud Firestore) is unavailable.');
  }

  const cleanToken = String(params.token || '').trim();
  if (!cleanToken || cleanToken.length < 20) {
    throw new Error('A valid FCM registration token is required.');
  }

  const deviceId = (await sha256Hex(cleanToken)).substring(0, 40);
  const now = new Date(nowMs).toISOString();

  await firestore.setDocumentById(
    'fcm_devices',
    deviceId,
    {
      token: cleanToken,
      platform: String(params.platform || 'android'),
      applicationId: String(params.applicationId || 'com.riyajul.zoya'),
      appVersion: String(params.appVersion || ''),
      versionCode: Number(params.versionCode) || 0,
      updatedAt: now,
      createdAt: now,
    },
    { merge: true }
  );

  fcmDevicesCountCache = null;
  return { deviceId };
}

export async function getFcmStatus(
  deps: Pick<WorkerFcmServiceDeps, 'firestore' | 'env' | 'nowMsFn'>
): Promise<{
  configured: boolean;
  projectId: string;
  topic: string;
  registeredDevicesCount: number;
}> {
  const creds = resolveWorkerServiceAccountCredentials(deps.env, TARGET_FIREBASE_PROJECT_ID);
  const projectId = creds?.projectId || deps.env.FIREBASE_PROJECT_ID || TARGET_FIREBASE_PROJECT_ID;
  const topic = getFcmTopic(deps.env);
  const nowMs = (deps.nowMsFn ?? (() => Date.now()))();
  let registeredDevicesCount = 0;

  if (
    fcmDevicesCountCache &&
    nowMs - fcmDevicesCountCache.cachedAt < FCM_DEVICES_COUNT_CACHE_TTL_MS
  ) {
    registeredDevicesCount = fcmDevicesCountCache.count;
  } else if (deps.firestore) {
    try {
      registeredDevicesCount = await deps.firestore.countCollectionDocs('fcm_devices');
      fcmDevicesCountCache = {
        count: registeredDevicesCount,
        cachedAt: nowMs,
      };
    } catch {
      // Ignore
    }
  }

  return {
    configured: Boolean(creds),
    projectId,
    topic,
    registeredDevicesCount,
  };
}

export async function sendReleasePushNotification(
  release: ReleaseMetadata,
  deps: WorkerFcmServiceDeps
): Promise<FcmSendResult> {
  const nowMsFn = deps.nowMsFn ?? (() => Date.now());
  const nowMs = nowMsFn();
  const topic = getFcmTopic(deps.env);
  const idempotencyKey = `${release.id}_v${release.versionCode}`;
  const { title, body, data } = buildReleaseNotificationContent(release, deps.env, nowMs);
  const creds = resolveWorkerServiceAccountCredentials(deps.env, TARGET_FIREBASE_PROJECT_ID);
  const projectId = creds?.projectId || deps.env.FIREBASE_PROJECT_ID || TARGET_FIREBASE_PROJECT_ID;

  if (!release.isPublished || !release.id || !release.versionName || release.versionCode <= 0) {
    return {
      sent: false,
      skipped: true,
      configured: Boolean(creds),
      idempotencyKey,
      topic,
      projectId,
      reason: 'Release is not published or has incomplete version metadata.',
      title,
      body,
      data,
    };
  }

  const binaryValid = await resolveReleaseBinaryVerified(
    deps.firestore,
    release,
    deps.r2Bucket
  );
  if (!binaryValid) {
    return {
      sent: false,
      skipped: true,
      configured: Boolean(creds),
      idempotencyKey,
      topic,
      projectId,
      reason: 'APK binary is missing or invalid in persistent storage.',
      title,
      body,
      data,
    };
  }

  if (isStagingProductionTopicBlocked(deps.env, topic)) {
    return {
      sent: false,
      skipped: true,
      configured: Boolean(creds),
      idempotencyKey,
      topic,
      projectId,
      reason:
        'Staging safety guard: refusing to send FCM notification to production topic "zoya_releases". Configure FCM_RELEASE_TOPIC=zoya_releases_staging.',
      title,
      body,
      data,
    };
  }

  if (release.notificationSentAt && release.notificationMessageId) {
    return {
      sent: false,
      alreadySent: true,
      configured: Boolean(creds),
      idempotencyKey,
      topic,
      projectId,
      messageId: release.notificationMessageId,
      sentAt: release.notificationSentAt,
      reason: 'Push notification was already recorded on this release document.',
      title,
      body,
      data,
    };
  }

  if (!creds) {
    return {
      sent: false,
      skipped: true,
      configured: false,
      idempotencyKey,
      topic,
      projectId,
      reason:
        'FCM service account credentials (FIREBASE_SERVICE_ACCOUNT_JSON or FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY) are not configured on the server.',
      title,
      body,
      data,
    };
  }

  // Atomic Firestore-backed idempotency & concurrency claim (safe across multiple Worker isolates)
  const claim = await claimFcmNotificationSlot(deps.firestore, idempotencyKey, {
    nowMs,
    payloadMeta: {
      idempotencyKey,
      releaseId: release.id,
      versionName: release.versionName,
      versionCode: release.versionCode,
      topic,
    },
  });

  if (!claim.claimed) {
    return {
      sent: false,
      alreadySent: true,
      configured: true,
      idempotencyKey,
      topic,
      projectId,
      messageId: claim.messageId,
      sentAt: claim.sentAt,
      reason: claim.inFlight
        ? 'Push notification for this release is already being dispatched.'
        : 'Push notification was already sent for this published release.',
      title,
      body,
      data,
    };
  }

  const fetchFn = deps.fetchFn ?? ((...args) => fetch(...args));

  try {
    const tokenInfo = await getFcmAccessToken(deps);
    if (!tokenInfo) {
      await releaseFcmNotificationSlot(deps.firestore, idempotencyKey, claim.leaseToken);
      return {
        sent: false,
        skipped: true,
        configured: false,
        idempotencyKey,
        topic,
        projectId,
        reason: 'FCM service account credentials are not configured on the server.',
        title,
        body,
        data,
      };
    }

    const notificationTag = `zoya_release_${release.id}_v${release.versionCode}`;

    // Topic-first broadcast: 1 FCM HTTP v1 subrequest scales to unlimited devices on Free tier
    const topicResult = await sendFcmV1Request(
      fetchFn,
      tokenInfo.projectId,
      tokenInfo.accessToken,
      { topic },
      title,
      body,
      data,
      notificationTag
    );

    if (!topicResult.ok) {
      await releaseFcmNotificationSlot(deps.firestore, idempotencyKey, claim.leaseToken);
      return {
        sent: false,
        configured: true,
        idempotencyKey,
        topic,
        projectId: tokenInfo.projectId,
        devicesTargeted: 0,
        devicesSucceeded: 0,
        reason: topicResult.errorMessage || 'FCM topic dispatch failed.',
        title,
        body,
        data,
      };
    }

    const sentAt = new Date(nowMsFn()).toISOString();
    const messageId = topicResult.messageId || `topic:${topic}`;

    if (deps.firestore) {
      try {
        await deps.firestore.setDocumentById('fcm_notifications', idempotencyKey, {
          idempotencyKey,
          releaseId: release.id,
          versionName: release.versionName,
          versionCode: release.versionCode,
          status: 'sent',
          deliveryMode: 'topic',
          messageId,
          topic,
          devicesNotified: 0,
          sentAt,
        });
      } catch {
        // Non-fatal idempotency record failure
      }
    }

    return {
      sent: true,
      configured: true,
      idempotencyKey,
      topic,
      projectId: tokenInfo.projectId,
      messageId,
      devicesTargeted: 0,
      devicesSucceeded: 0,
      sentAt,
      title,
      body,
      data,
    };
  } catch (err: unknown) {
    await releaseFcmNotificationSlot(deps.firestore, idempotencyKey, claim.leaseToken);
    return {
      sent: false,
      configured: true,
      idempotencyKey,
      topic,
      projectId,
      reason: err instanceof Error ? err.message : 'Failed to send FCM push notification.',
      title,
      body,
      data,
    };
  }
}

export function sanitizeNotificationText(raw: unknown, allowNewlines = false): string {
  if (typeof raw !== 'string') return '';
  const withoutControls = allowNewlines
    ? raw.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    : raw.replace(/[\x00-\x1F\x7F]/g, ' ');
  return withoutControls.replace(/\r\n/g, '\n').trim();
}

export function validateAndSanitizeManualNotification(input: {
  title?: unknown;
  message?: unknown;
  requestId?: unknown;
}):
  | { valid: true; title: string; message: string; requestId?: string }
  | { valid: false; error: string } {
  if (!input || typeof input !== 'object') {
    return { valid: false, error: 'Invalid request payload.' };
  }

  if (typeof input.title !== 'string') {
    return { valid: false, error: 'Notification title is required and must be a string.' };
  }
  if (typeof input.message !== 'string') {
    return { valid: false, error: 'Notification message is required and must be a string.' };
  }

  const title = sanitizeNotificationText(input.title, false);
  const message = sanitizeNotificationText(input.message, true);
  const requestId =
    typeof input.requestId === 'string' && input.requestId.trim().length > 0
      ? sanitizeNotificationText(input.requestId, false).slice(0, 80)
      : undefined;

  if (!title) {
    return { valid: false, error: 'Notification title cannot be empty.' };
  }
  if (title.length > MAX_MANUAL_TITLE_LENGTH) {
    return {
      valid: false,
      error: `Notification title cannot exceed ${MAX_MANUAL_TITLE_LENGTH} characters (received ${title.length}).`,
    };
  }

  if (!message) {
    return { valid: false, error: 'Notification message cannot be empty.' };
  }
  if (message.length > MAX_MANUAL_MESSAGE_LENGTH) {
    return {
      valid: false,
      error: `Notification message cannot exceed ${MAX_MANUAL_MESSAGE_LENGTH} characters (received ${message.length}).`,
    };
  }

  return { valid: true, title, message, requestId };
}

export async function sendManualPushNotification(
  params: {
    title: string;
    message: string;
    requestId?: string;
  },
  deps: WorkerFcmServiceDeps
): Promise<FcmSendResult> {
  const validation = validateAndSanitizeManualNotification(params);
  const topic = getFcmTopic(deps.env);
  const creds = resolveWorkerServiceAccountCredentials(deps.env, TARGET_FIREBASE_PROJECT_ID);
  const projectId = creds?.projectId || deps.env.FIREBASE_PROJECT_ID || TARGET_FIREBASE_PROJECT_ID;
  const nowMsFn = deps.nowMsFn ?? (() => Date.now());
  const nowMs = nowMsFn();

  if (!validation.valid) {
    return {
      sent: false,
      configured: Boolean(creds),
      idempotencyKey: '',
      topic,
      projectId,
      reason: validation.error,
      title: String(params?.title || ''),
      body: String(params?.message || ''),
      data: {},
    };
  }

  const { title, message, requestId } = validation;
  const contentHash = (await sha256Hex(`${title}\n${message}`)).substring(0, 32);
  const idempotencyKey = requestId
    ? `manual_req_${(await sha256Hex(requestId)).substring(0, 32)}`
    : `manual_msg_${contentHash}`;
  const contentDedupKey = `manual_msg_${contentHash}`;

  const sentAtIso = new Date(nowMs).toISOString();
  const data: Record<string, string> = {
    type: 'manual_notification',
    action: 'OPEN_ZOYA_APP',
    title,
    body: message,
    sentAt: sentAtIso,
  };

  if (isStagingProductionTopicBlocked(deps.env, topic)) {
    return {
      sent: false,
      skipped: true,
      configured: Boolean(creds),
      idempotencyKey,
      topic,
      projectId,
      reason:
        'Staging safety guard: refusing to broadcast manual notification to production topic "zoya_releases". Configure FCM_RELEASE_TOPIC=zoya_releases_staging.',
      title,
      body: message,
      data,
    };
  }

  if (!creds) {
    return {
      sent: false,
      skipped: true,
      configured: false,
      idempotencyKey,
      topic,
      projectId,
      reason:
        'FCM service account credentials (FIREBASE_SERVICE_ACCOUNT_JSON or FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY) are not configured on the server.',
      title,
      body: message,
      data,
    };
  }

  // Cross-isolate Firestore atomic deduplication & in-flight lease lock
  const claim = await claimFcmNotificationSlot(deps.firestore, contentDedupKey, {
    nowMs,
    requestId,
    dedupWindowMs: MANUAL_DEDUP_WINDOW_MS,
    payloadMeta: {
      idempotencyKey,
      requestId: requestId || null,
      type: 'manual_notification',
      title,
      body: message,
      topic,
    },
  });

  if (!claim.claimed) {
    return {
      sent: false,
      alreadySent: true,
      configured: true,
      idempotencyKey,
      topic,
      projectId,
      messageId: claim.messageId,
      sentAt: claim.sentAt,
      reason: claim.inFlight
        ? 'This notification is already being sent. Please wait.'
        : 'Duplicate notification prevented: An identical notification was just sent recently.',
      title,
      body: message,
      data,
    };
  }

  const fetchFn = deps.fetchFn ?? ((...args) => fetch(...args));

  try {
    const tokenInfo = await getFcmAccessToken(deps);
    if (!tokenInfo) {
      await releaseFcmNotificationSlot(deps.firestore, contentDedupKey, claim.leaseToken);
      return {
        sent: false,
        skipped: true,
        configured: false,
        idempotencyKey,
        topic,
        projectId,
        reason: 'FCM service account credentials are not configured on the server.',
        title,
        body: message,
        data,
      };
    }

    const notificationTag = `zoya_manual_${contentHash.substring(0, 12)}_${Math.floor(nowMs / 1000)}`;

    // Topic-first manual broadcast: 1 FCM HTTP v1 subrequest scales to unlimited devices on Free tier
    const topicResult = await sendFcmV1Request(
      fetchFn,
      tokenInfo.projectId,
      tokenInfo.accessToken,
      { topic },
      title,
      message,
      data,
      notificationTag,
      {
        collapseKey: 'zoya_manual_notification',
        clickAction: 'OPEN_ZOYA_APP',
      }
    );

    if (!topicResult.ok) {
      await releaseFcmNotificationSlot(deps.firestore, contentDedupKey, claim.leaseToken);
      return {
        sent: false,
        configured: true,
        idempotencyKey,
        topic,
        projectId: tokenInfo.projectId,
        devicesTargeted: 0,
        devicesSucceeded: 0,
        reason: topicResult.errorMessage || 'FCM HTTP v1 topic dispatch failed.',
        title,
        body: message,
        data,
      };
    }

    const finalNowMs = nowMsFn();
    const finalSentAt = new Date(finalNowMs).toISOString();
    const messageId = topicResult.messageId || `topic:${topic}`;

    if (deps.firestore) {
      try {
        await deps.firestore.setDocumentById('fcm_notifications', contentDedupKey, {
          idempotencyKey,
          requestId: requestId || null,
          type: 'manual_notification',
          title,
          body: message,
          status: 'sent',
          deliveryMode: 'topic',
          messageId,
          topic,
          devicesNotified: 0,
          sentAt: finalSentAt,
        });
      } catch {
        // Non-fatal if audit record cannot be written
      }
    }

    return {
      sent: true,
      configured: true,
      idempotencyKey,
      topic,
      projectId: tokenInfo.projectId,
      messageId,
      devicesTargeted: 0,
      devicesSucceeded: 0,
      sentAt: finalSentAt,
      title,
      body: message,
      data,
    };
  } catch (err: unknown) {
    await releaseFcmNotificationSlot(deps.firestore, contentDedupKey, claim.leaseToken);
    const safeErrorMsg =
      err instanceof Error ? err.message : 'Failed to send manual FCM notification.';
    return {
      sent: false,
      configured: true,
      idempotencyKey,
      topic,
      projectId,
      reason: safeErrorMsg,
      title,
      body: message,
      data,
    };
  }
}

async function sendFcmV1DeviceDataMessage(
  fetchFn: FetchLike,
  projectId: string,
  accessToken: string,
  token: string,
  data: Record<string, string>,
  collapseKey: string
): Promise<{ ok: boolean; messageId?: string; errorCode?: string; errorMessage?: string }> {
  const endpoint = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`;

  const fcmPayload = {
    message: {
      token,
      data,
      android: {
        priority: 'HIGH',
        collapse_key: collapseKey,
        ttl: '604800s',
      },
    },
  };

  const res = await fetchFn(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(fcmPayload),
  });

  const rawText = await res.text();
  let parsed: any = {};
  try {
    parsed = rawText ? JSON.parse(rawText) : {};
  } catch {
    // Ignore
  }

  if (res.ok && parsed.name) {
    return { ok: true, messageId: String(parsed.name) };
  }

  const errorCode =
    parsed?.error?.details?.[0]?.errorCode ||
    parsed?.error?.status ||
    String(res.status);
  const errorMessage = parsed?.error?.message || `FCM HTTP v1 error (${res.status})`;

  return { ok: false, errorCode, errorMessage };
}

function isStaleFcmTokenError(errorCode?: string, errorMessage?: string): boolean {
  const code = String(errorCode || '').toUpperCase();
  if (code === 'UNREGISTERED' || code === 'NOT_FOUND') {
    return true;
  }
  if (code === 'INVALID_ARGUMENT') {
    const msg = String(errorMessage || '').toLowerCase();
    return msg.includes('registration token') || msg.includes('not a valid fcm');
  }
  return false;
}

async function removeStaleTokenFromFcmDevices(
  firestore: WorkerFirestoreAdapter | null,
  fcmToken: string
): Promise<boolean> {
  if (!firestore) return false;
  try {
    const tokenDocId = (await sha256Hex(fcmToken)).substring(0, 40);
    await firestore.deleteDocumentById('fcm_devices', tokenDocId);
    fcmDevicesCountCache = null;
    return true;
  } catch {
    return false;
  }
}

export async function sendLicenseDeviceFcmNotification(
  params: LicenseFcmNotificationParams,
  deps: WorkerFcmServiceDeps
): Promise<LicenseFcmNotificationResult> {
  const cleanToken = typeof params.fcmToken === 'string' ? params.fcmToken.trim() : '';
  const cleanDeviceId = typeof params.deviceId === 'string' ? params.deviceId.trim() : '';
  const eventType = params.eventType;
  const eventId =
    typeof params.eventId === 'string' && params.eventId.trim().length > 0
      ? params.eventId.trim()
      : `evt_${crypto.randomUUID()}`;
  const creds = resolveWorkerServiceAccountCredentials(deps.env, TARGET_FIREBASE_PROJECT_ID);
  const configured = Boolean(creds || deps.licenseFcmTestSender);

  if (!cleanToken) {
    return {
      attempted: false,
      acceptedByFcm: false,
      skipped: true,
      configured,
      eventType,
      eventId,
      reason: 'No FCM registration token was registered for the bound device.',
    };
  }

  if (!cleanDeviceId) {
    return {
      attempted: false,
      acceptedByFcm: false,
      skipped: true,
      configured,
      eventType,
      eventId,
      reason: 'No bound deviceId was captured for this license event.',
    };
  }

  const safeBindingVersion =
    typeof params.bindingVersion === 'number' &&
    Number.isInteger(params.bindingVersion) &&
    params.bindingVersion >= 1
      ? params.bindingVersion
      : 1;

  const isRevoked = eventType === 'license_revoked';
  const title = isRevoked ? 'Zoya License Revoked' : 'Zoya License Unbound';
  const body = isRevoked
    ? 'Your Zoya license has been revoked. Licensed features are now disabled on this device.'
    : 'Your Zoya license was unbound from this device. Activate a license key to continue using licensed features.';
  const action = isRevoked ? 'SHOW_LICENSE_REVOKED' : 'OPEN_LICENSE_ACTIVATION';
  const collapseKey = isRevoked ? 'zoya_license_revoked' : 'zoya_license_unbound';
  const nowMs = (deps.nowMsFn ?? (() => Date.now()))();

  const data: Record<string, string> = {
    event: eventType,
    type: eventType,
    eventId,
    action,
    deviceId: cleanDeviceId,
    licenseId: String(params.licenseId || ''),
    maskedKey: String(params.maskedKey || ''),
    bindingVersion: String(safeBindingVersion),
    initiatedBy: params.initiatedBy === 'user' ? 'user' : 'admin',
    timestamp: String(params.timestamp || new Date(nowMs).toISOString()),
    title,
    body,
  };

  if (!configured) {
    return {
      attempted: false,
      acceptedByFcm: false,
      skipped: true,
      configured: false,
      eventType,
      eventId,
      reason: 'FCM service account credentials are not configured on the server.',
    };
  }

  const fetchFn = deps.fetchFn ?? ((...args) => fetch(...args));

  try {
    let result: { ok: boolean; messageId?: string; errorCode?: string; errorMessage?: string };

    if (deps.licenseFcmTestSender) {
      result = await deps.licenseFcmTestSender({
        token: cleanToken,
        data,
        collapseKey,
        eventType,
      });
    } else {
      const tokenInfo = await getFcmAccessToken(deps);
      if (!tokenInfo) {
        return {
          attempted: false,
          acceptedByFcm: false,
          skipped: true,
          configured: false,
          eventType,
          eventId,
          reason: 'FCM service account credentials are not configured on the server.',
        };
      }
      result = await sendFcmV1DeviceDataMessage(
        fetchFn,
        tokenInfo.projectId,
        tokenInfo.accessToken,
        cleanToken,
        data,
        collapseKey
      );
    }

    if (result.ok) {
      return {
        attempted: true,
        acceptedByFcm: true,
        configured: true,
        eventType,
        eventId,
        messageId: result.messageId,
        reason: 'FCM accepted the device-specific notification request.',
      };
    }

    let staleTokenRemoved = false;
    if (isStaleFcmTokenError(result.errorCode, result.errorMessage)) {
      staleTokenRemoved = await removeStaleTokenFromFcmDevices(deps.firestore, cleanToken);
    }

    return {
      attempted: true,
      acceptedByFcm: false,
      configured: true,
      eventType,
      eventId,
      staleTokenRemoved,
      errorCode: result.errorCode || 'FCM_SEND_FAILED',
      reason: result.errorMessage || 'FCM did not accept the notification request.',
    };
  } catch (err: unknown) {
    const safeMsg = err instanceof Error ? err.message : 'FCM dispatch failed.';
    return {
      attempted: true,
      acceptedByFcm: false,
      configured: true,
      eventType,
      eventId,
      errorCode: 'FCM_TRANSPORT_ERROR',
      reason: safeMsg,
    };
  }
}
