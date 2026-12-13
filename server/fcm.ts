import crypto from 'crypto';
import {
  TARGET_FIREBASE_PROJECT_ID,
  getServerServiceAccountCredentials,
  serverGetCollectionDocs,
  serverCountCollectionDocs,
  serverGetDocumentById,
  serverSetDocumentById,
  serverDeleteDocumentById,
} from './firebase';
import { ReleaseMetadata, resolveReleaseBinaryVerified } from './storage';

export const DEFAULT_FCM_TOPIC = 'zoya_releases';
export const DEFAULT_PRODUCTION_SITE_URL = 'https://zoya.voicehq.workers.dev';
export const FCM_DEVICES_COUNT_CACHE_TTL_MS = 60_000;

interface ServiceAccountCredentials {
  projectId: string;
  clientEmail: string;
  privateKey: string;
}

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

let cachedAccessToken: { token: string; expiresAt: number } | null = null;
let fcmDevicesCountCache: { count: number; cachedAt: number } | null = null;

export function clearFcmDevicesCountCache(): void {
  fcmDevicesCountCache = null;
}

export function getPublicSiteOrigin(): string {
  const envUrl = (
    process.env.PUBLIC_SITE_URL ||
    DEFAULT_PRODUCTION_SITE_URL
  ).trim();
  if (envUrl.startsWith('http://') || envUrl.startsWith('https://')) {
    return envUrl.replace(/\/+$/, '');
  }
  return DEFAULT_PRODUCTION_SITE_URL;
}

export function getFcmTopic(): string {
  const custom = (process.env.FCM_RELEASE_TOPIC || '').trim();
  return custom || DEFAULT_FCM_TOPIC;
}

/**
 * Resolves Firebase Service Account credentials strictly from server-side environment variables.
 * Defaults projectId to "zoya-updates" when not explicitly overridden.
 * Never exposes private keys or credentials to client code.
 */
export function getServiceAccountCredentials(): ServiceAccountCredentials | null {
  return getServerServiceAccountCredentials(TARGET_FIREBASE_PROJECT_ID);
}

/**
 * Generates an OAuth2 Bearer access token for Firebase Cloud Messaging HTTP v1 API
 * using Node's native crypto RS256 signer.
 */
async function getFcmAccessToken(creds: ServiceAccountCredentials): Promise<string> {
  const nowSec = Math.floor(Date.now() / 1000);
  if (cachedAccessToken && cachedAccessToken.expiresAt - 300 > nowSec) {
    return cachedAccessToken.token;
  }

  const header = Buffer.from(
    JSON.stringify({ alg: 'RS256', typ: 'JWT' })
  ).toString('base64url');

  const payload = Buffer.from(
    JSON.stringify({
      iss: creds.clientEmail,
      sub: creds.clientEmail,
      aud: 'https://oauth2.googleapis.com/token',
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      iat: nowSec,
      exp: nowSec + 3600,
    })
  ).toString('base64url');

  const unsignedJwt = `${header}.${payload}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(unsignedJwt);
  signer.end();
  const signature = signer.sign(creds.privateKey, 'base64url');
  const assertion = `${unsignedJwt}.${signature}`;

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }).toString(),
  });

  const tokenText = await tokenRes.text();
  let tokenData: any = {};
  try {
    tokenData = tokenText ? JSON.parse(tokenText) : {};
  } catch {
    throw new Error(`Invalid OAuth2 token response (${tokenRes.status})`);
  }

  if (!tokenRes.ok || !tokenData.access_token) {
    throw new Error(
      tokenData.error_description ||
        tokenData.error ||
        `Failed to obtain FCM OAuth2 access token (${tokenRes.status})`
    );
  }

  cachedAccessToken = {
    token: String(tokenData.access_token),
    expiresAt: nowSec + (Number(tokenData.expires_in) || 3600),
  };

  return cachedAccessToken.token;
}

/**
 * Builds the exact notification title, body, and data payload for a published release.
 */
export function buildReleaseNotificationContent(release: ReleaseMetadata): {
  title: string;
  body: string;
  data: Record<string, string>;
} {
  const siteOrigin = getPublicSiteOrigin();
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
    publishedAt: String(release.publishedAt || new Date().toISOString()),
  };

  return { title, body, data };
}

/**
 * Dispatches a single FCM HTTP v1 message to either a topic or a specific device token.
 */
async function sendFcmV1Request(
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

  const res = await fetch(endpoint, {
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
  const errorMessage =
    parsed?.error?.message || `FCM HTTP v1 error (${res.status})`;

  return { ok: false, errorCode, errorMessage };
}

/**
 * Registers an Android device's FCM registration token in Firestore (`/fcm_devices/{tokenHash}`).
 */
export async function registerFcmDeviceToken(params: {
  token: string;
  platform?: string;
  applicationId?: string;
  appVersion?: string;
  versionCode?: number;
}): Promise<{ deviceId: string }> {
  const cleanToken = String(params.token || '').trim();
  if (!cleanToken || cleanToken.length < 20) {
    throw new Error('A valid FCM registration token is required.');
  }

  const deviceId = crypto
    .createHash('sha256')
    .update(cleanToken)
    .digest('hex')
    .substring(0, 40);

  const now = new Date().toISOString();
  await serverSetDocumentById(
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

  clearFcmDevicesCountCache();
  return { deviceId };
}

/**
 * Returns non-secret FCM configuration status for the Admin Portal.
 * Uses Firestore aggregation `count()` with a 60-second in-memory cache
 * instead of downloading all `fcm_devices` documents.
 */
export async function getFcmStatus(): Promise<{
  configured: boolean;
  projectId: string;
  topic: string;
  registeredDevicesCount: number;
}> {
  const creds = getServiceAccountCredentials();
  const projectId =
    creds?.projectId || process.env.FIREBASE_PROJECT_ID || TARGET_FIREBASE_PROJECT_ID;
  const topic = getFcmTopic();
  let registeredDevicesCount = 0;

  if (
    fcmDevicesCountCache &&
    Date.now() - fcmDevicesCountCache.cachedAt < FCM_DEVICES_COUNT_CACHE_TTL_MS
  ) {
    registeredDevicesCount = fcmDevicesCountCache.count;
  } else {
    try {
      registeredDevicesCount = await serverCountCollectionDocs('fcm_devices');
      fcmDevicesCountCache = {
        count: registeredDevicesCount,
        cachedAt: Date.now(),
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

/**
 * Idempotently sends an FCM push notification for a newly published Zoya Android APK release.
 * - Never sends for unpublished drafts or releases with missing/invalid APK binaries.
 * - Enforces idempotency per (releaseId + versionCode) in Firestore `/fcm_notifications`.
 */
export async function sendReleasePushNotification(
  release: ReleaseMetadata
): Promise<FcmSendResult> {
  const topic = getFcmTopic();
  const idempotencyKey = `${release.id}_v${release.versionCode}`;
  const { title, body, data } = buildReleaseNotificationContent(release);
  const creds = getServiceAccountCredentials();
  const projectId =
    creds?.projectId || process.env.FIREBASE_PROJECT_ID || TARGET_FIREBASE_PROJECT_ID;

  // 1. Guard: Never send for unpublished drafts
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

  // 2. Guard: Never send if APK binary is missing or invalid in persistent storage
  // Safely verify binaryVerified metadata first to avoid duplicate 512 KB chunk_0 reads
  const binaryValid = await resolveReleaseBinaryVerified(release);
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

  // 3. Guard: Idempotency check in Firestore `/fcm_notifications/{idempotencyKey}`
  try {
    const existingSnap = await serverGetDocumentById('fcm_notifications', idempotencyKey);
    if (existingSnap.exists && existingSnap.data) {
      const existingData = existingSnap.data;
      if (existingData.status === 'sent') {
        return {
          sent: false,
          alreadySent: true,
          configured: Boolean(creds),
          idempotencyKey,
          topic,
          projectId,
          messageId: existingData.messageId,
          sentAt: existingData.sentAt,
          reason: 'Push notification was already sent for this published release.',
          title,
          body,
          data,
        };
      }
    }
  } catch (err) {
    console.warn('FCM idempotency check warning:', err);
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

  // 4. Verify server-side Firebase service account credentials are configured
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

  try {
    const accessToken = await getFcmAccessToken(creds);
    const notificationTag = `zoya_release_${release.id}_v${release.versionCode}`;

    // 5. Send to FCM topic (`zoya_releases`)
    const topicResult = await sendFcmV1Request(
      creds.projectId,
      accessToken,
      { topic },
      title,
      body,
      data,
      notificationTag
    );

    // 6. Also broadcast to any explicitly registered Android device tokens in `/fcm_devices`
    let devicesTargeted = 0;
    let devicesSucceeded = 0;
    try {
      const deviceDocs = await serverGetCollectionDocs('fcm_devices');
      devicesTargeted = deviceDocs.length;
      const staleDeviceIds: string[] = [];

      const tokenPromises = deviceDocs.map(async (deviceDoc) => {
        const devData = deviceDoc.data;
        const devToken = String(devData?.token || '').trim();
        if (!devToken) return;

        const res = await sendFcmV1Request(
          creds.projectId,
          accessToken,
          { token: devToken },
          title,
          body,
          data,
          notificationTag
        );

        if (res.ok) {
          devicesSucceeded += 1;
        } else if (
          res.errorCode === 'UNREGISTERED' ||
          res.errorCode === 'NOT_FOUND'
        ) {
          staleDeviceIds.push(deviceDoc.id);
        }
      });

      await Promise.allSettled(tokenPromises);

      if (staleDeviceIds.length > 0) {
        await Promise.allSettled(
          staleDeviceIds.map((id) => serverDeleteDocumentById('fcm_devices', id))
        );
        clearFcmDevicesCountCache();
      }
    } catch (devErr) {
      console.warn('FCM registered devices broadcast notice:', devErr);
    }

    if (!topicResult.ok && devicesSucceeded === 0) {
      return {
        sent: false,
        configured: true,
        idempotencyKey,
        topic,
        projectId: creds.projectId,
        devicesTargeted,
        devicesSucceeded,
        reason: topicResult.errorMessage || 'FCM dispatch failed.',
        title,
        body,
        data,
      };
    }

    const sentAt = new Date().toISOString();
    const messageId = topicResult.messageId || `devices:${devicesSucceeded}`;

    // 7. Record idempotency lock in Firestore `/fcm_notifications/{idempotencyKey}`
    try {
      await serverSetDocumentById('fcm_notifications', idempotencyKey, {
        idempotencyKey,
        releaseId: release.id,
        versionName: release.versionName,
        versionCode: release.versionCode,
        status: 'sent',
        messageId,
        topic,
        devicesNotified: devicesSucceeded,
        sentAt,
      });
    } catch (err) {
      console.warn('Could not save FCM idempotency record:', err);
    }

    return {
      sent: true,
      configured: true,
      idempotencyKey,
      topic,
      projectId: creds.projectId,
      messageId,
      devicesTargeted,
      devicesSucceeded,
      sentAt,
      title,
      body,
      data,
    };
  } catch (err: unknown) {
    console.error('FCM sendReleasePushNotification error:', err instanceof Error ? err.message : 'Unknown error');
    return {
      sent: false,
      configured: true,
      idempotencyKey,
      topic,
      projectId: creds.projectId,
      reason: err instanceof Error ? err.message : 'Failed to send FCM push notification.',
      title,
      body,
      data,
    };
  }
}

export const MAX_MANUAL_TITLE_LENGTH = 60;
export const MAX_MANUAL_MESSAGE_LENGTH = 200;
const MANUAL_DEDUP_WINDOW_MS = 60 * 1000; // 60s window to prevent double-click / repeated identical sends

const inFlightManualKeys = new Set<string>();
const recentManualSends = new Map<string, { sentAt: string; timestampMs: number; messageId: string }>();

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

/**
 * Sends an administrator-initiated manual push notification to the `zoya_releases` topic
 * (and registered devices) via FCM HTTP v1 without modifying any APK release state.
 */
export async function sendManualPushNotification(params: {
  title: string;
  message: string;
  requestId?: string;
}): Promise<FcmSendResult> {
  const validation = validateAndSanitizeManualNotification(params);
  const topic = getFcmTopic();
  const creds = getServiceAccountCredentials();
  const projectId =
    creds?.projectId || process.env.FIREBASE_PROJECT_ID || TARGET_FIREBASE_PROJECT_ID;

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
  const contentHash = crypto
    .createHash('sha256')
    .update(`${title}\n${message}`)
    .digest('hex')
    .substring(0, 32);
  const idempotencyKey = requestId
    ? `manual_req_${crypto.createHash('sha256').update(requestId).digest('hex').substring(0, 32)}`
    : `manual_msg_${contentHash}`;
  const contentDedupKey = `manual_msg_${contentHash}`;

  const nowMs = Date.now();
  const sentAtIso = new Date(nowMs).toISOString();
  const data: Record<string, string> = {
    type: 'manual_notification',
    action: 'OPEN_ZOYA_APP',
    title,
    body: message,
    sentAt: sentAtIso,
  };

  // 1. Prevent concurrent in-flight duplicate sends (e.g., rapid double-click)
  if (inFlightManualKeys.has(idempotencyKey) || inFlightManualKeys.has(contentDedupKey)) {
    return {
      sent: false,
      alreadySent: true,
      configured: Boolean(creds),
      idempotencyKey,
      topic,
      projectId,
      reason: 'This notification is already being sent. Please wait.',
      title,
      body: message,
      data,
    };
  }

  // 2. Check recent in-memory duplicate sends within cooldown window
  const recentByReq = recentManualSends.get(idempotencyKey);
  const recentByContent = recentManualSends.get(contentDedupKey);
  const activeRecent =
    recentByReq ||
    (recentByContent && nowMs - recentByContent.timestampMs < MANUAL_DEDUP_WINDOW_MS
      ? recentByContent
      : null);

  if (activeRecent) {
    return {
      sent: false,
      alreadySent: true,
      configured: Boolean(creds),
      idempotencyKey,
      topic,
      projectId,
      messageId: activeRecent.messageId,
      sentAt: activeRecent.sentAt,
      reason: 'Duplicate notification prevented: An identical notification was just sent less than a minute ago.',
      title,
      body: message,
      data,
    };
  }

  // 3. Check persistent Firestore deduplication record across serverless instances
  try {
    const existingSnap = await serverGetDocumentById('fcm_notifications', contentDedupKey);
    if (existingSnap.exists && existingSnap.data) {
      const existingData = existingSnap.data;
      const prevSentMs = existingData?.sentAt ? Date.parse(String(existingData.sentAt)) : 0;
      if (
        existingData?.status === 'sent' &&
        ((requestId && existingData.requestId === requestId) ||
          (prevSentMs > 0 && nowMs - prevSentMs < MANUAL_DEDUP_WINDOW_MS))
      ) {
        return {
          sent: false,
          alreadySent: true,
          configured: Boolean(creds),
          idempotencyKey,
          topic,
          projectId,
          messageId: existingData.messageId,
          sentAt: existingData.sentAt,
          reason: 'Duplicate notification prevented: An identical notification was just sent recently.',
          title,
          body: message,
          data,
        };
      }
    }
  } catch {
    // Non-fatal if Firestore check is unavailable
  }

  // 4. Verify server-side Firebase service account credentials are configured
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

  inFlightManualKeys.add(idempotencyKey);
  inFlightManualKeys.add(contentDedupKey);

  try {
    const accessToken = await getFcmAccessToken(creds);
    const notificationTag = `zoya_manual_${contentHash.substring(0, 12)}_${Math.floor(nowMs / 1000)}`;

    // 5. Send to FCM topic (`zoya_releases`)
    const topicResult = await sendFcmV1Request(
      creds.projectId,
      accessToken,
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

    // 6. Also broadcast to any explicitly registered Android device tokens in `/fcm_devices`
    let devicesTargeted = 0;
    let devicesSucceeded = 0;
    try {
      const deviceDocs = await serverGetCollectionDocs('fcm_devices');
      devicesTargeted = deviceDocs.length;
      const staleDeviceIds: string[] = [];

      const tokenPromises = deviceDocs.map(async (deviceDoc) => {
        const devData = deviceDoc.data;
        const devToken = String(devData?.token || '').trim();
        if (!devToken) return;

        const res = await sendFcmV1Request(
          creds.projectId,
          accessToken,
          { token: devToken },
          title,
          message,
          data,
          notificationTag,
          {
            collapseKey: 'zoya_manual_notification',
            clickAction: 'OPEN_ZOYA_APP',
          }
        );

        if (res.ok) {
          devicesSucceeded += 1;
        } else if (
          res.errorCode === 'UNREGISTERED' ||
          res.errorCode === 'NOT_FOUND'
        ) {
          staleDeviceIds.push(deviceDoc.id);
        }
      });

      await Promise.allSettled(tokenPromises);

      if (staleDeviceIds.length > 0) {
        await Promise.allSettled(
          staleDeviceIds.map((id) => serverDeleteDocumentById('fcm_devices', id))
        );
        clearFcmDevicesCountCache();
      }
    } catch {
      // Ignore device token broadcast warning
    }

    if (!topicResult.ok && devicesSucceeded === 0) {
      console.error('FCM manual notification dispatch failed:', {
        topic,
        projectId: creds.projectId,
        errorCode: topicResult.errorCode || 'UNKNOWN',
        errorMessage: topicResult.errorMessage || 'FCM dispatch failed',
      });
      return {
        sent: false,
        configured: true,
        idempotencyKey,
        topic,
        projectId: creds.projectId,
        devicesTargeted,
        devicesSucceeded,
        reason: topicResult.errorMessage || 'FCM HTTP v1 dispatch failed.',
        title,
        body: message,
        data,
      };
    }

    const finalSentAt = new Date().toISOString();
    const messageId = topicResult.messageId || `devices:${devicesSucceeded}`;

    recentManualSends.set(idempotencyKey, {
      sentAt: finalSentAt,
      timestampMs: Date.now(),
      messageId,
    });
    recentManualSends.set(contentDedupKey, {
      sentAt: finalSentAt,
      timestampMs: Date.now(),
      messageId,
    });

    try {
      await serverSetDocumentById('fcm_notifications', contentDedupKey, {
        idempotencyKey,
        requestId: requestId || null,
        type: 'manual_notification',
        title,
        body: message,
        status: 'sent',
        messageId,
        topic,
        devicesNotified: devicesSucceeded,
        sentAt: finalSentAt,
      });
    } catch {
      // Non-fatal if audit record cannot be written
    }

    return {
      sent: true,
      configured: true,
      idempotencyKey,
      topic,
      projectId: creds.projectId,
      messageId,
      devicesTargeted,
      devicesSucceeded,
      sentAt: finalSentAt,
      title,
      body: message,
      data,
    };
  } catch (err: unknown) {
    const safeErrorMsg = err instanceof Error ? err.message : 'Failed to send manual FCM notification.';
    console.error('FCM sendManualPushNotification error:', {
      topic,
      projectId: creds.projectId,
      error: safeErrorMsg,
    });
    return {
      sent: false,
      configured: true,
      idempotencyKey,
      topic,
      projectId: creds.projectId,
      reason: safeErrorMsg,
      title,
      body: message,
      data,
    };
  } finally {
    inFlightManualKeys.delete(idempotencyKey);
    inFlightManualKeys.delete(contentDedupKey);
  }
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

let licenseFcmTestSender: LicenseFcmTestSender | null = null;

/**
 * Test-only hook allowing automated tests to inspect device-specific license FCM payloads
 * and simulate FCM acceptance, stale token errors, or network outages without live calls.
 */
export function setLicenseFcmSenderForTesting(sender: LicenseFcmTestSender | null): void {
  licenseFcmTestSender = sender;
}

/**
 * Dispatches a high-priority data-only FCM HTTP v1 message strictly to a single device token.
 * Data-only messages invoke Android FirebaseMessagingService.onMessageReceived() immediately
 * in both foreground and background states so the client can lock features right away.
 * Never targets a topic or broadcasts to multiple devices.
 */
async function sendFcmV1DeviceDataMessage(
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

  const res = await fetch(endpoint, {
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
  const errorMessage =
    parsed?.error?.message || `FCM HTTP v1 error (${res.status})`;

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

/**
 * Best-effort cleanup of a stale FCM token from legacy `/fcm_devices` collection
 * (the license document itself already clears `deviceFcmToken` atomically during unbind/revoke).
 */
async function removeStaleTokenFromFcmDevices(fcmToken: string): Promise<boolean> {
  try {
    const tokenDocId = crypto
      .createHash('sha256')
      .update(fcmToken)
      .digest('hex')
      .substring(0, 40);
    await serverDeleteDocumentById('fcm_devices', tokenDocId);
    clearFcmDevicesCountCache();
    return true;
  } catch {
    return false;
  }
}

/**
 * Sends a device-specific FCM push notification for a committed license unbind or revocation event.
 * - MUST only be invoked AFTER the Firestore transaction commits.
 * - Targets ONLY the single captured device FCM token (never topics or broadcasts).
 * - Includes the exact captured `deviceId`, a unique server-generated `eventId`, and the
 *   bindingVersion of the specific binding affected by the event.
 * - Never throws; failures are captured safely so committed unbind/revoke operations are never rolled back.
 * - Never logs plaintext license keys, FCM tokens, private keys, or customer PII.
 * - Reports `acceptedByFcm` honestly (FCM accepting a send request does not guarantee device delivery).
 */
export async function sendLicenseDeviceFcmNotification(
  params: LicenseFcmNotificationParams
): Promise<LicenseFcmNotificationResult> {
  const cleanToken = typeof params.fcmToken === 'string' ? params.fcmToken.trim() : '';
  const cleanDeviceId = typeof params.deviceId === 'string' ? params.deviceId.trim() : '';
  const eventType = params.eventType;
  const eventId =
    typeof params.eventId === 'string' && params.eventId.trim().length > 0
      ? params.eventId.trim()
      : `evt_${crypto.randomUUID()}`;
  const creds = getServiceAccountCredentials();
  const configured = Boolean(creds || licenseFcmTestSender);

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
    timestamp: String(params.timestamp || new Date().toISOString()),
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

  try {
    let result: { ok: boolean; messageId?: string; errorCode?: string; errorMessage?: string };

    if (licenseFcmTestSender) {
      result = await licenseFcmTestSender({
        token: cleanToken,
        data,
        collapseKey,
        eventType,
      });
    } else if (creds) {
      const accessToken = await getFcmAccessToken(creds);
      result = await sendFcmV1DeviceDataMessage(
        creds.projectId,
        accessToken,
        cleanToken,
        data,
        collapseKey
      );
    } else {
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
      staleTokenRemoved = await removeStaleTokenFromFcmDevices(cleanToken);
    }

    console.warn('License device FCM dispatch not accepted:', {
      eventType,
      eventId,
      licenseId: params.licenseId,
      errorCode: result.errorCode || 'UNKNOWN',
      staleTokenRemoved,
    });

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
    console.warn('License device FCM dispatch error:', {
      eventType,
      eventId,
      licenseId: params.licenseId,
      error: safeMsg,
    });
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

