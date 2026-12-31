/**
 * Cloudflare Worker Admin API HTTP handlers:
 * - POST   /api/admin/login
 * - GET    /api/admin/session
 * - POST   /api/admin/logout
 * - GET    /api/admin/github-test | /api/admin/releases/github-test | /api/admin/releases?action=github-test
 * - GET    /api/admin/releases
 * - DELETE /api/admin/releases | /api/admin/releases/:id
 * - GET    /api/admin/upload?phase=capabilities
 * - POST   /api/admin/upload?phase=github-stream (zero-copy stream to GitHub Draft Release + HTTP Range manifest verification)
 * - POST   /api/admin/publish (GitHub draft asset verification + flip draft:false + Firestore atomic lock + rollback)
 * - POST   /api/admin/notify (topic-first FCM broadcast)
 * - GET/POST/PATCH/DELETE /api/admin/licenses* (POST-only on /api/admin/licenses/:id/key)
 */

import { verifySameOriginRequest } from '../auth/userAuth';
import {
  getFcmStatus,
  getFcmTopic,
  getProductionFcmGuardError,
  sendManualPushNotification,
  sendReleasePushNotification,
  validateAndSanitizeManualNotification,
} from '../fcm/service';
import {
  computeLicenseStats,
  createLifetimeLicense,
  deleteRevokedLicenseByAdmin,
  getAllLicenses,
  getLicenseById,
  rebindLicenseDeviceByAdmin,
  replaceLicenseKeyByAdmin,
  restoreOwnerDeviceBindingByAdmin,
  revealLicenseKeyByAdmin,
  revokeLicense,
} from '../licenses/adminService';
import {
  EntitlementSigningConfigurationError,
  WorkerLicenseStorageError,
  sanitizeLicenseForResponse,
} from '../licenses/service';
import { applyWorkerRateLimitHeaders, checkWorkerRateLimit } from '../rateLimit';
import { OFFICIAL_ZOYA_PACKAGE } from '../releases/apkParser';
import {
  GITHUB_STREAM_MAX_APK_FILE_SIZE,
  GITHUB_STREAM_MIN_APK_FILE_SIZE,
  GitHubReleasesError,
  assertProductionGitHubTargetSafe,
  deleteGitHubReleaseForDraft,
  finalizeGitHubReleasePublication,
  getGitHubReleasesConfig,
  isAllowedGitHubAssetUrl,
  revertGitHubReleaseToDraft,
  streamAndVerifyGitHubDraftApk,
  verifyGitHubDraftReleaseAssetForPublish,
  verifyGitHubReleasesConnectionReadOnly,
} from '../releases/githubReleases';
import {
  type ReleaseMetadata,
  ReleaseMigrationConflictError,
  WorkerReleaseStorageError,
  acquireReleasePublishLock,
  deleteRelease,
  getAllReleases,
  getLatestPublishedRelease,
  getReleaseById,
  migrateReleaseGitHubMetadata,
  releaseReleasePublishLock,
  resolveReleaseBinaryVerified,
  saveRelease,
  updateReleaseNotificationMetadata,
} from '../releases/storage';
import { isValidReleaseId } from '../releases/routes';
import type { WorkerRequestContext } from '../types';
import {
  AdminAuthConfigurationError,
  applyAdminSecurityHeaders,
  authenticateAdmin,
  authenticateAdminPin,
  buildAdminSessionCookie,
  createAdminToken,
  extractAdminAuthTokenDetails,
  getAdminJwtSecret,
  getAdminPin,
  verifyAdminToken,
} from './auth';

const MAX_JSON_BODY_BYTES = 1024 * 1024; // 1 MB JSON payload cap

function writeJson(
  headers: Headers,
  status: number,
  body: unknown,
  cacheControl?: string
): Response {
  headers.set('Content-Type', 'application/json; charset=utf-8');
  if (cacheControl) {
    headers.set('Cache-Control', cacheControl);
  }
  return new Response(JSON.stringify(body), {
    status,
    headers,
  });
}

function writeError(headers: Headers, status: number, message: string, code?: string): Response {
  return writeJson(headers, status, {
    success: false,
    ...(code ? { code } : status === 503 ? { code: 'STORAGE_UNAVAILABLE' } : {}),
    error: message,
  });
}

async function parseJsonBody<T>(request: Request): Promise<T> {
  const rawText = await request.text();
  if (new TextEncoder().encode(rawText).byteLength > MAX_JSON_BODY_BYTES) {
    throw new Error('Request body too large (max 1MB)');
  }
  const trimmed = rawText.trim();
  if (!trimmed) {
    return {} as T;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error('Invalid JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid JSON');
  }
  return parsed as T;
}

export async function handleWorkerAdminRoutes(
  context: WorkerRequestContext
): Promise<Response | null> {
  const { request, env, url, pathname, method, services, fetchFn, customFetchFn, nowMsFn } =
    context;

  const isAdminPath = pathname === '/api/admin' || pathname.startsWith('/api/admin/');
  if (!isAdminPath) {
    return null;
  }

  const headers = new Headers();
  applyAdminSecurityHeaders(request, headers, env);

  if (method === 'OPTIONS') {
    return new Response(null, { status: 204, headers });
  }

  const nowMs = nowMsFn();

  try {
    // ----------------------------------------------------
    // PUBLIC ADMIN AUTH ENDPOINTS
    // ----------------------------------------------------

    // 1. POST /api/admin/login
    if (pathname === '/api/admin/login') {
      if (method !== 'POST') {
        return writeError(headers, 405, `Method ${method} Not Allowed. Expected POST.`);
      }

      if (!verifySameOriginRequest(request, env)) {
        return writeError(
          headers,
          403,
          'Cross-origin admin login requests are not permitted.',
          'CSRF_ORIGIN_MISMATCH'
        );
      }

      const loginRateLimit = checkWorkerRateLimit(request, {
        namespace: 'admin_login',
        maxRequests: 10,
        windowMs: 60_000,
        nowMs,
      });
      applyWorkerRateLimitHeaders(headers, loginRateLimit);

      if (!loginRateLimit.allowed) {
        return writeJson(headers, 429, {
          success: false,
          code: 'RATE_LIMITED',
          error: `Too many login attempts. Please wait ${loginRateLimit.retryAfterSeconds}s before trying again.`,
        });
      }

      // Fail closed immediately if ZOYA_ADMIN_PIN or ADMIN_JWT_SECRET is missing/invalid
      getAdminPin(env);
      getAdminJwtSecret(env);

      let body: { pin?: string | number; email?: string; password?: string } = {};
      try {
        body = await parseJsonBody<{ pin?: string | number; email?: string; password?: string }>(
          request
        );
      } catch (err) {
        return writeError(headers, 400, err instanceof Error ? err.message : 'Invalid JSON body.');
      }

      const pin =
        body && body.pin !== undefined && body.pin !== null ? String(body.pin).trim() : '';
      const email = body && typeof body.email === 'string' ? body.email.trim() : '';
      const password = body && typeof body.password === 'string' ? body.password : '';

      let user = null;
      if (pin.length > 0) {
        user = authenticateAdminPin(pin, env);
      } else if (email || password) {
        user = authenticateAdmin(email, password, env);
      } else {
        return writeError(headers, 400, 'Administrator PIN is required.');
      }

      if (!user) {
        return writeError(headers, 401, 'Invalid administrator PIN.');
      }

      const token = await createAdminToken(user, env, nowMsFn());
      headers.append('Set-Cookie', buildAdminSessionCookie(request, token, 7200, env));

      return writeJson(headers, 200, {
        success: true,
        token,
        user: { email: user.email, name: user.name, role: user.role },
      });
    }

    // 2. GET /api/admin/session
    if (pathname === '/api/admin/session') {
      if (method !== 'GET') {
        return writeError(headers, 405, `Method ${method} Not Allowed. Expected GET.`);
      }

      const { token } = await extractAdminAuthTokenDetails(request, env, nowMs);
      const user = await verifyAdminToken(token, env, nowMs);

      if (!user) {
        return writeJson(headers, 200, { authenticated: false });
      }

      return writeJson(headers, 200, {
        authenticated: true,
        token,
        user: { email: user.email, name: user.name, role: user.role },
      });
    }

    // 3. POST /api/admin/logout
    if (pathname === '/api/admin/logout') {
      if (method !== 'POST') {
        return writeError(headers, 405, `Method ${method} Not Allowed. Expected POST.`);
      }
      if (!verifySameOriginRequest(request, env, { requireOriginOrReferer: true })) {
        return writeError(
          headers,
          403,
          'Cross-origin logout requests are not permitted.',
          'CSRF_ORIGIN_MISMATCH'
        );
      }

      headers.append('Set-Cookie', buildAdminSessionCookie(request, '', 0, env));
      return writeJson(headers, 200, {
        success: true,
        message: 'Logged out successfully.',
      });
    }

    // ----------------------------------------------------
    // PROTECTED ADMIN ENDPOINTS (Require Valid JWT)
    // ----------------------------------------------------
    const { token, source: tokenSource } = await extractAdminAuthTokenDetails(request, env, nowMs);
    const adminUser = await verifyAdminToken(token, env, nowMs);

    if (!adminUser) {
      return writeError(
        headers,
        401,
        'Unauthorized: Admin authentication token is required or expired.'
      );
    }

    const isMutatingMethod =
      method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';
    if (
      isMutatingMethod &&
      tokenSource === 'cookie' &&
      !verifySameOriginRequest(request, env, { requireOriginOrReferer: true })
    ) {
      return writeError(
        headers,
        403,
        'Cross-origin cookie-authenticated admin requests are not permitted.',
        'CSRF_ORIGIN_MISMATCH'
      );
    }

    // 4. Read-only GitHub Releases Connection Check
    if (
      method === 'GET' &&
      (pathname === '/api/admin/github-test' ||
        pathname === '/api/admin/releases/github-test' ||
        (pathname === '/api/admin/releases' && url.searchParams.get('action') === 'github-test'))
    ) {
      const result = await verifyGitHubReleasesConnectionReadOnly({
        env,
        fetchFn,
        adapterOverride: context.githubAdapter,
      });
      return writeJson(
        headers,
        200,
        result,
        'no-store, no-cache, must-revalidate, private'
      );
    }

    // 5. GET /api/admin/releases
    if (pathname === '/api/admin/releases' && method === 'GET') {
      const [releases, fcmStatus] = await Promise.all([
        getAllReleases(services.firestore),
        getFcmStatus({
          firestore: services.firestore,
          env,
          nowMsFn,
        }),
      ]);
      releases.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

      const enriched = await Promise.all(
        releases.map(async (r) => ({
          ...r,
          binaryVerified: await resolveReleaseBinaryVerified(services.firestore, r),
        }))
      );

      return writeJson(
        headers,
        200,
        { success: true, releases: enriched, fcmStatus },
        'no-store, no-cache, must-revalidate, private'
      );
    }

    // 6. GET /api/admin/upload (capabilities | disabled legacy status)
    if (pathname === '/api/admin/upload' && method === 'GET') {
      const phase = (url.searchParams.get('phase') || '').trim();

      if (phase === 'capabilities') {
        const ghConfig = getGitHubReleasesConfig(env);
        const githubReady = Boolean(context.githubAdapter || ghConfig.configured);
        return writeJson(headers, 200, {
          success: true,
          uploadMode: githubReady ? 'github_stream' : 'github_unconfigured',
          githubConfigured: githubReady,
          owner: ghConfig.owner,
          repo: ghConfig.repo,
          maxFileSize: GITHUB_STREAM_MAX_APK_FILE_SIZE,
        });
      }

      if (phase === 'status') {
        return writeError(
          headers,
          410,
          'Legacy Firestore chunk uploads are disabled on Cloudflare Workers Free tier. Use direct GitHub Releases streaming upload (?phase=github-stream).',
          'LEGACY_FIRESTORE_UPLOAD_DISABLED_ON_CLOUDFLARE'
        );
      }

      return writeError(headers, 400, 'Unsupported GET upload phase.');
    }

    // 7. POST /api/admin/upload (Zero-Copy GitHub Draft Release Streaming Protocol)
    if (pathname === '/api/admin/upload' && method === 'POST') {
      const phase = (url.searchParams.get('phase') || '').trim();

      if (phase === 'github-stream') {
        if (!services.firestore) {
          return writeError(
            headers,
            503,
            'Persistent storage (Cloud Firestore) is unavailable.',
            'STORAGE_UNAVAILABLE'
          );
        }

        const ghConfig = getGitHubReleasesConfig(env);
        const githubReady = Boolean(context.githubAdapter || ghConfig.configured);
        if (!githubReady) {
          return writeError(
            headers,
            503,
            'GitHub Releases storage credentials (GITHUB_RELEASES_TOKEN) are not configured on this Worker.',
            'GITHUB_STORAGE_NOT_CONFIGURED'
          );
        }

        // Enforce production-only GitHub repository guard before touching GitHub
        assertProductionGitHubTargetSafe(env);

        const rawFilename = (request.headers.get('x-filename') || '').trim();
        const rawBase = rawFilename.split(/[/\\]/).pop() || '';
        const safeFileName = rawBase.replace(/[^a-zA-Z0-9._-]/g, '_');
        if (!safeFileName || !safeFileName.toLowerCase().endsWith('.apk')) {
          return writeError(
            headers,
            400,
            'Invalid APK filename: x-filename header must end with .apk.',
            'INVALID_APK_FILENAME'
          );
        }

        const rawFileSize = (request.headers.get('x-file-size') || '').trim();
        const expectedFileSize = Number(rawFileSize);
        if (
          !rawFileSize ||
          !Number.isInteger(expectedFileSize) ||
          expectedFileSize < GITHUB_STREAM_MIN_APK_FILE_SIZE ||
          expectedFileSize > GITHUB_STREAM_MAX_APK_FILE_SIZE
        ) {
          return writeError(
            headers,
            400,
            `Invalid x-file-size header: expected an integer between ${GITHUB_STREAM_MIN_APK_FILE_SIZE} and ${GITHUB_STREAM_MAX_APK_FILE_SIZE} bytes.`,
            'INVALID_APK_SIZE'
          );
        }

        const contentLengthHeader = (request.headers.get('content-length') || '').trim();
        if (contentLengthHeader) {
          const parsedContentLength = Number(contentLengthHeader);
          if (
            !Number.isInteger(parsedContentLength) ||
            parsedContentLength !== expectedFileSize
          ) {
            return writeError(
              headers,
              400,
              `Content-Length (${contentLengthHeader}) does not match declared x-file-size (${expectedFileSize}).`,
              'CONTENT_LENGTH_MISMATCH'
            );
          }
        }

        const expectedSha256 = (request.headers.get('x-file-sha256') || '').trim().toLowerCase();
        if (!/^[a-f0-9]{64}$/.test(expectedSha256)) {
          return writeError(
            headers,
            400,
            'Valid 64-character lowercase SHA-256 hex digest is required in x-file-sha256 header.',
            'INVALID_SHA256'
          );
        }

        const versionNameHint = (request.headers.get('x-version-name') || '').trim();
        const versionCodeHint = Number((request.headers.get('x-version-code') || '').trim());
        if (
          !versionNameHint ||
          !Number.isInteger(versionCodeHint) ||
          versionCodeHint <= 0
        ) {
          return writeError(
            headers,
            400,
            'Valid x-version-name and positive integer x-version-code headers are required.',
            'INVALID_VERSION_HEADERS'
          );
        }

        if (!request.body) {
          return writeError(
            headers,
            400,
            'Empty request body: raw APK binary stream is required.',
            'EMPTY_UPLOAD_BODY'
          );
        }

        const latestPublished = await getLatestPublishedRelease(services.firestore);
        if (latestPublished && versionCodeHint <= latestPublished.versionCode) {
          return writeError(
            headers,
            409,
            `Version downgrade/duplicate blocked: APK versionCode (${versionCodeHint}) must be strictly greater than latest published release ${latestPublished.versionName} (code ${latestPublished.versionCode}).`,
            'VERSION_CODE_NOT_MONOTONIC'
          );
        }

        const streamed = await streamAndVerifyGitHubDraftApk(
          {
            fileName: safeFileName,
            expectedFileSize,
            sha256: expectedSha256,
            versionNameHint,
            versionCodeHint,
            bodyStream: request.body,
            latestPublishedVersionCode: latestPublished ? latestPublished.versionCode : undefined,
            latestPublishedVersionName: latestPublished ? latestPublished.versionName : undefined,
          },
          {
            env,
            fetchFn,
            adapterOverride: context.githubAdapter,
          }
        );

        const ts = nowMsFn();
        const draftId = `rel_${ts}_${Math.random().toString(36).substring(2, 7)}`;
        const storageKey = `${ts}-${safeFileName}`;
        const downloadUrl = `/api/releases/download?id=${draftId}`;
        const nowIso = new Date(ts).toISOString();

        const newDraft: ReleaseMetadata = {
          id: draftId,
          versionName: streamed.apkMeta.versionName,
          versionCode: streamed.apkMeta.versionCode,
          applicationId: streamed.apkMeta.packageName,
          fileName: safeFileName,
          fileSize: streamed.verifiedSize,
          fileSizeFormatted: streamed.apkMeta.fileSizeFormatted,
          sha256: expectedSha256,
          storageKey,
          storagePath: `github://${ghConfig.owner}/${ghConfig.repo}/${streamed.githubTagName}/${streamed.githubAssetName}`,
          storageBackend: 'github',
          githubReleaseId: streamed.githubReleaseId,
          githubAssetId: streamed.githubAssetId,
          githubTagName: streamed.githubTagName,
          githubDownloadUrl: streamed.githubDownloadUrl,
          binaryVerified: true,
          downloadUrl,
          releaseDate: '',
          releaseNotes: '',
          minAndroidVersion: streamed.apkMeta.minAndroidVersion,
          minSdkVersion: streamed.apkMeta.minSdkVersion,
          targetSdkVersion: streamed.apkMeta.targetSdkVersion,
          targetAndroidVersion: streamed.apkMeta.targetAndroidVersion,
          isPublished: false,
          createdAt: nowIso,
          updatedAt: nowIso,
        };

        await saveRelease(services.firestore, newDraft, ts);

        return writeJson(headers, 201, {
          success: true,
          message:
            'APK streamed directly to GitHub Draft Release, inspected via HTTP Range reads, and verified. Ready for release publication.',
          draft: newDraft,
          verification: {
            storageBackend: 'github',
            bytesReadForInspection: streamed.totalBytesReadForInspection,
            githubReleaseId: streamed.githubReleaseId,
            githubAssetId: streamed.githubAssetId,
            githubTagName: streamed.githubTagName,
          },
        });
      }

      // Explicitly disable legacy Firestore chunk/single-request upload on Cloudflare Workers
      return writeError(
        headers,
        410,
        'Legacy Firestore chunk upload/reassembly is disabled on Cloudflare Workers Free tier. Stream APKs directly to GitHub Draft Releases using ?phase=github-stream.',
        'LEGACY_FIRESTORE_UPLOAD_DISABLED_ON_CLOUDFLARE'
      );
    }

    // 8. POST /api/admin/publish
    if (pathname === '/api/admin/publish' && method === 'POST') {
      let body: { draftId?: string; releaseNotes?: string };
      try {
        body = await parseJsonBody(request);
      } catch (err) {
        return writeError(headers, 400, err instanceof Error ? err.message : 'Invalid JSON body.');
      }

      const draftId = typeof body.draftId === 'string' ? body.draftId.trim() : '';
      if (!draftId) {
        return writeError(headers, 400, 'Draft ID is required.');
      }

      // Production-only safety guard: enforce canonical GitHub repo and FCM topic before publishing
      assertProductionGitHubTargetSafe(env);
      const targetTopic = getFcmTopic(env);
      const fcmGuardError = getProductionFcmGuardError(env, targetTopic);
      if (fcmGuardError) {
        return writeError(headers, 403, fcmGuardError, 'NON_PRODUCTION_TOPIC_BLOCKED');
      }

      // Atomic Firestore-backed distributed publish lock (safe across multiple Worker isolates)
      const lock = await acquireReleasePublishLock(
        services.firestore,
        draftId,
        adminUser.email,
        nowMsFn()
      );
      if (!lock.acquired) {
        return writeError(
          headers,
          409,
          'Release publication is already in progress for this draft. Please wait for the active publish operation to finish.',
          'PUBLISH_IN_PROGRESS'
        );
      }

      try {
        const draft = await getReleaseById(services.firestore, draftId);
        if (!draft) {
          return writeError(headers, 404, 'Draft release record not found.');
        }

        if (draft.isPublished) {
          return writeError(
            headers,
            400,
            `Release ${draft.versionName} (versionCode ${draft.versionCode}) is already published.`
          );
        }

        const isGitHubDraft = Boolean(
          (draft.storageBackend === 'github' ||
            (typeof draft.githubDownloadUrl === 'string' &&
              draft.githubDownloadUrl.startsWith('https://'))) &&
            typeof draft.githubReleaseId === 'number' &&
            draft.githubReleaseId > 0
        );
        if (!isGitHubDraft) {
          return writeError(
            headers,
            410,
            'Cannot publish legacy Firestore-chunk draft on Cloudflare Workers Free tier (27+ MB chunk reassembly exceeds Free-tier limits). Please re-upload the APK via GitHub Releases streaming.',
            'LEGACY_FIRESTORE_PUBLISH_UNSUPPORTED_ON_WORKER'
          );
        }

        const versionName = (draft.versionName || '').trim();
        const versionCode = Number(draft.versionCode);
        const applicationId = (draft.applicationId || '').trim();

        if (applicationId !== OFFICIAL_ZOYA_PACKAGE) {
          return writeError(
            headers,
            400,
            `Cannot publish release: APK package name "${applicationId}" does not match official Zoya package "${OFFICIAL_ZOYA_PACKAGE}".`
          );
        }
        if (!versionName) {
          return writeError(headers, 400, 'Cannot publish release: APK versionName is missing.');
        }
        if (
          !versionCode ||
          Number.isNaN(versionCode) ||
          versionCode <= 0 ||
          !Number.isInteger(versionCode)
        ) {
          return writeError(
            headers,
            400,
            'Cannot publish release: APK versionCode must be a positive integer.'
          );
        }

        const latestPublished = await getLatestPublishedRelease(services.firestore);
        if (latestPublished && latestPublished.id !== draft.id) {
          if (versionCode <= latestPublished.versionCode) {
            return writeError(
              headers,
              400,
              `Cannot publish release: APK versionCode (${versionCode}) must be strictly greater than the currently published release (${latestPublished.versionName}, versionCode ${latestPublished.versionCode}) to prevent duplicate or downgrade releases.`
            );
          }
        }

        const cleanReleaseNotes = (body.releaseNotes || '').trim();
        const ghDeps = {
          env,
          fetchFn,
          adapterOverride: context.githubAdapter,
        };

        // Step 1: Lightweight GitHub Draft Release asset re-verification (1 JSON subrequest, 0 APK bytes)
        const ghAssetCheck = await verifyGitHubDraftReleaseAssetForPublish(
          {
            githubReleaseId: draft.githubReleaseId!,
            githubAssetId: draft.githubAssetId,
            expectedFileSize: draft.fileSize,
          },
          ghDeps
        );
        if (!ghAssetCheck.valid) {
          return writeError(
            headers,
            400,
            `Cannot publish release: ${ghAssetCheck.reason || 'GitHub draft APK asset failed verification.'}`,
            'GITHUB_ASSET_VERIFICATION_FAILED'
          );
        }

        // Step 2: Flip GitHub Draft Release to live published (draft: false)
        let githubPublishedLive = false;
        let publishedGitHubRelease = null;
        try {
          publishedGitHubRelease = await finalizeGitHubReleasePublication(
            ghAssetCheck.githubReleaseId,
            ghDeps
          );
          githubPublishedLive = true;
        } catch (ghErr) {
          if (ghErr instanceof GitHubReleasesError) {
            return writeError(headers, ghErr.status, ghErr.message, ghErr.code);
          }
          return writeError(
            headers,
            502,
            ghErr instanceof Error
              ? ghErr.message
              : 'Failed to publish GitHub Draft Release.'
          );
        }

        // Resolve canonical post-publish GitHub asset metadata (GitHub may update
        // browser_download_url from an untagged draft URL to the published tag URL).
        const publishedAssets = Array.isArray(publishedGitHubRelease?.assets)
          ? publishedGitHubRelease.assets
          : [];
        const publishedAsset =
          publishedAssets.find((a) => a && a.id === ghAssetCheck.githubAssetId) ||
          publishedAssets.find(
            (a) => a && typeof a.name === 'string' && a.name.toLowerCase().endsWith('.apk')
          );
        const publishedAssetUrl = String(publishedAsset?.browser_download_url || '').trim();
        const canonicalGitHubDownloadUrl = isAllowedGitHubAssetUrl(publishedAssetUrl)
          ? publishedAssetUrl
          : ghAssetCheck.githubDownloadUrl || draft.githubDownloadUrl || '';
        const canonicalGitHubAssetId =
          typeof publishedAsset?.id === 'number' && publishedAsset.id > 0
            ? publishedAsset.id
            : ghAssetCheck.githubAssetId;
        const canonicalGitHubTagName =
          (publishedGitHubRelease?.tag_name || '').trim() ||
          ghAssetCheck.githubTagName ||
          draft.githubTagName;

        if (!canonicalGitHubAssetId || !isAllowedGitHubAssetUrl(canonicalGitHubDownloadUrl)) {
          if (githubPublishedLive) {
            await revertGitHubReleaseToDraft(ghAssetCheck.githubReleaseId, ghDeps);
          }
          return writeError(
            headers,
            502,
            'Published GitHub Release is missing a verified APK asset download URL. Release was reverted to draft.',
            'GITHUB_ASSET_VERIFICATION_FAILED'
          );
        }

        // Step 3: Commit isPublished: true to Cloud Firestore with 3x retry & atomic rollback
        const publishMs = nowMsFn();
        const nowIso = new Date(publishMs).toISOString();
        const serverReleaseDate = nowIso.split('T')[0];

        const updatedRelease: ReleaseMetadata = {
          ...draft,
          versionName,
          versionCode,
          applicationId,
          fileSize: ghAssetCheck.verifiedSize,
          downloadUrl: draft.downloadUrl || `/api/releases/download?id=${draft.id}`,
          releaseNotes: cleanReleaseNotes,
          releaseDate: serverReleaseDate,
          isPublished: true,
          binaryVerified: true,
          storageBackend: 'github',
          githubReleaseId: ghAssetCheck.githubReleaseId,
          githubAssetId: canonicalGitHubAssetId,
          githubTagName: canonicalGitHubTagName,
          githubDownloadUrl: canonicalGitHubDownloadUrl,
          publishedAt: nowIso,
          updatedAt: nowIso,
        };

        let firestoreCommitted = false;
        let lastFirestoreErr: unknown = null;
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            await saveRelease(services.firestore, updatedRelease, nowMsFn());
            firestoreCommitted = true;
            break;
          } catch (fsErr) {
            lastFirestoreErr = fsErr;
            if (attempt < 3) {
              await new Promise((resolve) => setTimeout(resolve, 150 * attempt));
            }
          }
        }

        if (!firestoreCommitted) {
          if (githubPublishedLive) {
            await revertGitHubReleaseToDraft(ghAssetCheck.githubReleaseId, ghDeps);
          }
          console.error(
            'Firestore commit failed during release publish; rolled back GitHub release to draft:',
            lastFirestoreErr
          );
          return writeError(
            headers,
            503,
            'Failed to commit published release state to Cloud Firestore. GitHub release was safely reverted to draft; please retry.',
            'STORAGE_UNAVAILABLE'
          );
        }

        // Step 4: Trigger topic-first idempotent FCM push notification ONLY after Firestore commit
        const notificationResult = await sendReleasePushNotification(updatedRelease, {
          firestore: services.firestore,
          env,
          fetchFn: customFetchFn,
          nowMsFn,
        });

        if (notificationResult.sent && notificationResult.sentAt) {
          updatedRelease.notificationSentAt = notificationResult.sentAt;
          updatedRelease.notificationMessageId = notificationResult.messageId;
          await updateReleaseNotificationMetadata(
            services.firestore,
            updatedRelease.id,
            notificationResult.sentAt,
            notificationResult.messageId,
            nowMsFn()
          );
        }

        return writeJson(headers, 200, {
          success: true,
          message: 'Release published successfully.',
          release: updatedRelease,
          notification: notificationResult,
        });
      } finally {
        await releaseReleasePublishLock(services.firestore, draftId, lock.lockToken);
      }
    }

    // 8b. POST /api/admin/releases/:id/migrate-github (In-place migration of legacy published release)
    if (
      pathname.startsWith('/api/admin/releases/') &&
      pathname.endsWith('/migrate-github')
    ) {
      if (method !== 'POST') {
        return writeError(
          headers,
          405,
          `Method ${method} Not Allowed on /api/admin/releases/:id/migrate-github. Expected POST.`
        );
      }

      const rawId = pathname
        .slice('/api/admin/releases/'.length, -'/migrate-github'.length)
        .replace(/\/+$/, '')
        .trim();
      if (!isValidReleaseId(rawId)) {
        return writeError(headers, 400, 'Invalid release ID format.', 'INVALID_RELEASE_ID');
      }

      if (!services.firestore) {
        return writeError(
          headers,
          503,
          'Persistent storage (Cloud Firestore) is unavailable.',
          'STORAGE_UNAVAILABLE'
        );
      }

      const ghConfig = getGitHubReleasesConfig(env);
      const githubReady = Boolean(context.githubAdapter || ghConfig.configured);
      if (!githubReady) {
        return writeError(
          headers,
          503,
          'GitHub Releases storage credentials (GITHUB_RELEASES_TOKEN) are not configured on this Worker.',
          'GITHUB_STORAGE_NOT_CONFIGURED'
        );
      }

      assertProductionGitHubTargetSafe(env);

      const rawFilename = (request.headers.get('x-filename') || '').trim();
      const rawBase = rawFilename.split(/[/\\]/).pop() || '';
      const safeFileName = rawBase.replace(/[^a-zA-Z0-9._-]/g, '_');
      if (!safeFileName || !safeFileName.toLowerCase().endsWith('.apk')) {
        return writeError(
          headers,
          400,
          'Invalid APK filename: x-filename header must end with .apk.',
          'INVALID_APK_FILENAME'
        );
      }

      const rawFileSize = (request.headers.get('x-file-size') || '').trim();
      const expectedFileSize = Number(rawFileSize);
      if (
        !rawFileSize ||
        !Number.isInteger(expectedFileSize) ||
        expectedFileSize < GITHUB_STREAM_MIN_APK_FILE_SIZE ||
        expectedFileSize > GITHUB_STREAM_MAX_APK_FILE_SIZE
      ) {
        return writeError(
          headers,
          400,
          `Invalid x-file-size header: expected an integer between ${GITHUB_STREAM_MIN_APK_FILE_SIZE} and ${GITHUB_STREAM_MAX_APK_FILE_SIZE} bytes.`,
          'INVALID_APK_SIZE'
        );
      }

      const contentLengthHeader = (request.headers.get('content-length') || '').trim();
      if (contentLengthHeader) {
        const parsedContentLength = Number(contentLengthHeader);
        if (!Number.isInteger(parsedContentLength) || parsedContentLength !== expectedFileSize) {
          return writeError(
            headers,
            400,
            `Content-Length (${contentLengthHeader}) does not match declared x-file-size (${expectedFileSize}).`,
            'CONTENT_LENGTH_MISMATCH'
          );
        }
      }

      const expectedSha256 = (request.headers.get('x-file-sha256') || '').trim().toLowerCase();
      if (!/^[a-f0-9]{64}$/.test(expectedSha256)) {
        return writeError(
          headers,
          400,
          'Valid 64-character lowercase SHA-256 hex digest is required in x-file-sha256 header.',
          'INVALID_SHA256'
        );
      }

      const versionNameHint = (request.headers.get('x-version-name') || '').trim();
      const versionCodeHint = Number((request.headers.get('x-version-code') || '').trim());
      if (!versionNameHint || !Number.isInteger(versionCodeHint) || versionCodeHint <= 0) {
        return writeError(
          headers,
          400,
          'Valid x-version-name and positive integer x-version-code headers are required.',
          'INVALID_VERSION_HEADERS'
        );
      }

      if (!request.body) {
        return writeError(
          headers,
          400,
          'Empty request body: raw APK binary stream is required.',
          'EMPTY_UPLOAD_BODY'
        );
      }

      const lock = await acquireReleasePublishLock(
        services.firestore,
        rawId,
        adminUser.email,
        nowMsFn()
      );
      if (!lock.acquired) {
        return writeError(
          headers,
          409,
          'Release migration/publication is already in progress for this release.',
          'PUBLISH_IN_PROGRESS'
        );
      }

      try {
        const existing = await getReleaseById(services.firestore, rawId);
        if (!existing) {
          return writeError(headers, 404, 'Target release record not found.', 'RELEASE_NOT_FOUND');
        }
        if (!existing.isPublished) {
          return writeError(
            headers,
            400,
            'Only published legacy releases can be migrated in place.',
            'RELEASE_NOT_PUBLISHED'
          );
        }

        const alreadyMigrated = Boolean(
          existing.storageBackend === 'github' &&
            ((typeof existing.githubDownloadUrl === 'string' &&
              isAllowedGitHubAssetUrl(existing.githubDownloadUrl)) ||
              (typeof existing.githubAssetId === 'number' && existing.githubAssetId > 0))
        );
        if (alreadyMigrated) {
          return writeError(
            headers,
            409,
            `Release ${existing.id} is already backed by GitHub Releases.`,
            'ALREADY_MIGRATED_TO_GITHUB'
          );
        }

        if (existing.applicationId !== OFFICIAL_ZOYA_PACKAGE) {
          return writeError(
            headers,
            400,
            `Target release applicationId "${existing.applicationId}" does not match "${OFFICIAL_ZOYA_PACKAGE}".`,
            'INVALID_PACKAGE_NAME'
          );
        }

        if (expectedFileSize !== Number(existing.fileSize)) {
          return writeError(
            headers,
            409,
            `APK file size (${expectedFileSize} bytes) does not match existing release size (${existing.fileSize} bytes).`,
            'MIGRATION_SIZE_MISMATCH'
          );
        }

        const existingSha256 = String(existing.sha256 || '').trim().toLowerCase();
        if (!existingSha256 || expectedSha256 !== existingSha256) {
          return writeError(
            headers,
            409,
            `APK SHA-256 (${expectedSha256}) does not match existing release checksum (${existingSha256}). Migration aborted.`,
            'MIGRATION_CHECKSUM_MISMATCH'
          );
        }

        if (
          versionNameHint !== String(existing.versionName || '').trim() ||
          versionCodeHint !== Number(existing.versionCode)
        ) {
          return writeError(
            headers,
            409,
            `APK version (${versionNameHint} / ${versionCodeHint}) does not match existing release (${existing.versionName} / ${existing.versionCode}).`,
            'MIGRATION_VERSION_MISMATCH'
          );
        }

        const ghDeps = {
          env,
          fetchFn,
          adapterOverride: context.githubAdapter,
        };

        const streamed = await streamAndVerifyGitHubDraftApk(
          {
            fileName: safeFileName,
            expectedFileSize,
            sha256: existingSha256,
            versionNameHint: existing.versionName,
            versionCodeHint: existing.versionCode,
            expectedVersionName: existing.versionName,
            allowEqualVersion: true,
            releaseNotes: existing.releaseNotes || '',
            bodyStream: request.body,
          },
          ghDeps
        );

        const ghAssetCheck = await verifyGitHubDraftReleaseAssetForPublish(
          {
            githubReleaseId: streamed.githubReleaseId,
            githubAssetId: streamed.githubAssetId,
            expectedFileSize: existing.fileSize,
            expectedAssetName: streamed.githubAssetName,
          },
          ghDeps
        );
        if (!ghAssetCheck.valid) {
          await deleteGitHubReleaseForDraft(
            streamed.githubReleaseId,
            streamed.githubTagName,
            ghDeps
          );
          return writeError(
            headers,
            400,
            `Cannot migrate release: ${ghAssetCheck.reason || 'GitHub draft APK asset failed verification.'}`,
            'GITHUB_ASSET_VERIFICATION_FAILED'
          );
        }

        let githubPublishedLive = false;
        let publishedGitHubRelease = null;
        try {
          publishedGitHubRelease = await finalizeGitHubReleasePublication(
            ghAssetCheck.githubReleaseId,
            ghDeps
          );
          githubPublishedLive = true;
        } catch (ghErr) {
          if (ghErr instanceof GitHubReleasesError) {
            return writeError(headers, ghErr.status, ghErr.message, ghErr.code);
          }
          return writeError(
            headers,
            502,
            ghErr instanceof Error
              ? ghErr.message
              : 'Failed to publish GitHub Release for migration.'
          );
        }

        const publishedAssets = Array.isArray(publishedGitHubRelease?.assets)
          ? publishedGitHubRelease.assets
          : [];
        const publishedAsset =
          publishedAssets.find((a) => a && a.id === ghAssetCheck.githubAssetId) ||
          publishedAssets.find(
            (a) => a && typeof a.name === 'string' && a.name.toLowerCase().endsWith('.apk')
          );
        const publishedAssetUrl = String(publishedAsset?.browser_download_url || '').trim();
        const canonicalGitHubDownloadUrl = isAllowedGitHubAssetUrl(publishedAssetUrl)
          ? publishedAssetUrl
          : ghAssetCheck.githubDownloadUrl;
        const canonicalGitHubAssetId =
          typeof publishedAsset?.id === 'number' && publishedAsset.id > 0
            ? publishedAsset.id
            : ghAssetCheck.githubAssetId;
        const canonicalGitHubTagName =
          (publishedGitHubRelease?.tag_name || '').trim() ||
          ghAssetCheck.githubTagName ||
          streamed.githubTagName;

        if (!canonicalGitHubAssetId || !isAllowedGitHubAssetUrl(canonicalGitHubDownloadUrl)) {
          if (githubPublishedLive) {
            await revertGitHubReleaseToDraft(ghAssetCheck.githubReleaseId, ghDeps);
          }
          return writeError(
            headers,
            502,
            'Published GitHub Release is missing a verified APK asset download URL. Release was reverted to draft.',
            'GITHUB_ASSET_VERIFICATION_FAILED'
          );
        }

        let migratedRelease: ReleaseMetadata | null = null;
        let lastFirestoreErr: unknown = null;
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            migratedRelease = await migrateReleaseGitHubMetadata(
              services.firestore,
              existing.id,
              {
                versionName: existing.versionName,
                versionCode: existing.versionCode,
                fileSize: existing.fileSize,
                sha256: existingSha256,
              },
              {
                githubReleaseId: ghAssetCheck.githubReleaseId,
                githubAssetId: canonicalGitHubAssetId,
                githubTagName: canonicalGitHubTagName,
                githubDownloadUrl: canonicalGitHubDownloadUrl,
              },
              nowMsFn()
            );
            break;
          } catch (fsErr) {
            if (fsErr instanceof ReleaseMigrationConflictError) {
              if (githubPublishedLive) {
                await revertGitHubReleaseToDraft(ghAssetCheck.githubReleaseId, ghDeps);
              }
              return writeError(headers, fsErr.status, fsErr.message, fsErr.code);
            }
            lastFirestoreErr = fsErr;
            if (attempt < 3) {
              await new Promise((resolve) => setTimeout(resolve, 150 * attempt));
            }
          }
        }

        if (!migratedRelease) {
          if (githubPublishedLive) {
            await revertGitHubReleaseToDraft(ghAssetCheck.githubReleaseId, ghDeps);
          }
          console.error(
            'Firestore commit failed during release migration; reverted GitHub release to draft:',
            lastFirestoreErr
          );
          return writeError(
            headers,
            503,
            'Failed to attach GitHub asset metadata to Cloud Firestore. GitHub release was safely reverted to draft; existing release data is unchanged.',
            'STORAGE_UNAVAILABLE'
          );
        }

        return writeJson(headers, 200, {
          success: true,
          message: `Release ${migratedRelease.versionName} (${migratedRelease.id}) migrated cleanly to GitHub Releases without altering release ID, version, checksum, or publication date.`,
          release: migratedRelease,
          verification: {
            storageBackend: 'github',
            bytesReadForInspection: streamed.totalBytesReadForInspection,
            serverSha256Verified: streamed.serverSha256Verified,
            githubReleaseId: canonicalGitHubAssetId ? ghAssetCheck.githubReleaseId : 0,
            githubAssetId: canonicalGitHubAssetId,
            githubTagName: canonicalGitHubTagName,
          },
        });
      } finally {
        await releaseReleasePublishLock(services.firestore, rawId, lock.lockToken);
      }
    }

    // 9. DELETE /api/admin/releases/:id or /api/admin/releases?id=...
    if (
      (pathname.startsWith('/api/admin/releases/') || pathname === '/api/admin/releases') &&
      method === 'DELETE'
    ) {
      const queryId = url.searchParams.get('id');
      const pathId = pathname.startsWith('/api/admin/releases/')
        ? pathname.substring('/api/admin/releases/'.length)
        : '';
      const id = (queryId || pathId || '').trim();

      if (!id) {
        return writeError(headers, 400, 'Release ID required.');
      }

      const existing = await getReleaseById(services.firestore, id);
      if (!existing) {
        return writeError(headers, 404, 'Release not found.');
      }

      const deleted = await deleteRelease(services.firestore, id);
      if (!deleted) {
        return writeError(headers, 404, 'Release not found.');
      }

      // Clean up unpublished GitHub Draft Release to avoid orphaned draft binaries
      if (!existing.isPublished && existing.githubReleaseId && existing.githubReleaseId > 0) {
        await deleteGitHubReleaseForDraft(existing.githubReleaseId, existing.githubTagName, {
          env,
          fetchFn,
          adapterOverride: context.githubAdapter,
        });
      }

      return writeJson(headers, 200, { success: true, message: 'Release deleted.' });
    }

    // 10. POST /api/admin/notify
    if (pathname === '/api/admin/notify') {
      if (method !== 'POST') {
        return writeError(headers, 405, `Method ${method} Not Allowed. Expected POST.`);
      }

      let body: { title?: unknown; message?: unknown; requestId?: unknown } = {};
      try {
        body = await parseJsonBody(request);
      } catch (err) {
        return writeError(headers, 400, err instanceof Error ? err.message : 'Invalid JSON body.');
      }

      const validation = validateAndSanitizeManualNotification(body);
      if (!validation.valid) {
        return writeError(headers, 400, validation.error);
      }

      const result = await sendManualPushNotification(
        {
          title: validation.title,
          message: validation.message,
          requestId: validation.requestId,
        },
        {
          firestore: services.firestore,
          env,
          fetchFn: customFetchFn,
          nowMsFn,
        }
      );

      if (result.alreadySent) {
        return writeJson(headers, 409, {
          success: false,
          error: result.reason || 'Duplicate notification prevented.',
          notification: result,
        });
      }

      if (result.skipped && result.configured) {
        return writeJson(headers, 403, {
          success: false,
          code: 'NON_PRODUCTION_TOPIC_BLOCKED',
          error: result.reason || 'Notification blocked by production-only safety guard.',
          notification: result,
        });
      }

      if (!result.configured) {
        return writeJson(headers, 503, {
          success: false,
          error:
            result.reason ||
            'Firebase Cloud Messaging credentials are not configured on the server.',
          notification: result,
        });
      }

      if (!result.sent) {
        return writeJson(headers, 502, {
          success: false,
          error: result.reason || 'Failed to dispatch push notification via FCM.',
          notification: result,
        });
      }

      return writeJson(headers, 200, {
        success: true,
        message: `Push notification "${result.title}" sent to topic "${result.topic}".`,
        notification: result,
      });
    }

    // ----------------------------------------------------
    // LIFETIME LICENSE MANAGEMENT ENDPOINTS (Admin Only)
    // ----------------------------------------------------
    const licenseDeps = {
      firestore: services.firestore,
      env,
      fetchFn: customFetchFn,
      nowMsFn,
      licenseFcmTestSender: context.licenseFcmTestSender,
    };

    // 11. GET /api/admin/licenses
    if (pathname === '/api/admin/licenses' && method === 'GET') {
      const licenses = await getAllLicenses(licenseDeps);
      const stats = computeLicenseStats(licenses);
      return writeJson(headers, 200, {
        success: true,
        stats,
        licenses: licenses.map(sanitizeLicenseForResponse),
      });
    }

    // 12. POST /api/admin/licenses
    if (pathname === '/api/admin/licenses' && method === 'POST') {
      let body: Record<string, unknown> = {};
      try {
        body = await parseJsonBody(request);
      } catch (err) {
        return writeError(headers, 400, err instanceof Error ? err.message : 'Invalid JSON body.');
      }

      const created = await createLifetimeLicense(body, adminUser, licenseDeps);
      if (!created.success) {
        return writeError(headers, created.status, created.error);
      }

      return writeJson(headers, 201, {
        success: true,
        message: `Lifetime license generated for ${created.license.customerName} (Unactivated).`,
        generatedKey: created.generatedKey,
        license: sanitizeLicenseForResponse(created.license),
      });
    }

    // 13. GET / POST / PATCH /api/admin/licenses/:id or POST /api/admin/licenses/:id/key
    if (pathname.startsWith('/api/admin/licenses/')) {
      const queryId = url.searchParams.get('id');
      const rawSubPath = pathname.substring('/api/admin/licenses/'.length).trim();
      const isKeyRequest = rawSubPath.endsWith('/key');
      const cleanSubPath = isKeyRequest ? rawSubPath.slice(0, -'/key'.length).trim() : rawSubPath;
      const licenseId = (
        cleanSubPath && cleanSubPath !== ':id' && cleanSubPath !== '[id]'
          ? cleanSubPath
          : queryId || ''
      ).trim();

      if (!licenseId) {
        return writeError(headers, 400, 'License ID is required.');
      }

      // Strictly POST-only for /api/admin/licenses/:id/key (prevents CSRF/history leakage of plaintext keys)
      if (isKeyRequest) {
        if (method !== 'POST') {
          return writeError(
            headers,
            405,
            `Method ${method} Not Allowed on /api/admin/licenses/:id/key. Expected POST.`,
            'METHOD_NOT_ALLOWED'
          );
        }
        const revealed = await revealLicenseKeyByAdmin(licenseId, adminUser, licenseDeps);
        if (!revealed.success) {
          return writeError(
            headers,
            revealed.status,
            revealed.error || 'Failed to retrieve license key.',
            revealed.code
          );
        }
        return writeJson(headers, 200, {
          success: true,
          licenseKey: revealed.licenseKey,
        });
      }

      // GET /api/admin/licenses/:id
      if (method === 'GET') {
        const license = await getLicenseById(licenseId, licenseDeps);
        if (!license) {
          return writeError(headers, 404, 'License record not found.');
        }
        return writeJson(headers, 200, {
          success: true,
          license: sanitizeLicenseForResponse(license),
        });
      }

      // POST or PATCH /api/admin/licenses/:id
      if (method === 'POST' || method === 'PATCH') {
        let body: { action?: unknown; reason?: unknown } = {};
        try {
          body = await parseJsonBody(request);
        } catch (err) {
          return writeError(headers, 400, err instanceof Error ? err.message : 'Invalid JSON body.');
        }

        const action = typeof body.action === 'string' ? body.action.trim() : '';

        if (action === 'reveal' || action === 'get_key') {
          const revealed = await revealLicenseKeyByAdmin(licenseId, adminUser, licenseDeps);
          if (!revealed.success) {
            return writeError(
              headers,
              revealed.status,
              revealed.error || 'Failed to retrieve license key.',
              revealed.code
            );
          }
          return writeJson(headers, 200, {
            success: true,
            licenseKey: revealed.licenseKey,
          });
        }

        if (action === 'rebind' || action === 'unbind') {
          const rebound = await rebindLicenseDeviceByAdmin(licenseId, body, adminUser, licenseDeps);
          if (!rebound.success) {
            return writeError(headers, rebound.status, rebound.error, rebound.code);
          }
          return writeJson(headers, 200, {
            success: true,
            message: `License device unbound by administrator (${adminUser.name}). Key is now ready for activation on a new phone.`,
            license: sanitizeLicenseForResponse(rebound.license),
          });
        }

        if (action === 'restore_device') {
          const restored = await restoreOwnerDeviceBindingByAdmin(
            licenseId,
            body,
            adminUser,
            licenseDeps
          );
          if (!restored.success) {
            return writeError(headers, restored.status, restored.error, restored.code);
          }
          return writeJson(headers, 200, {
            success: true,
            message: `Verified owner device binding restored to ${restored.license.linkedDevice?.deviceModel} (${restored.license.linkedDevice?.deviceId}).`,
            license: sanitizeLicenseForResponse(restored.license),
          });
        }

        if (action === 'replace_key' || action === 'replace-key') {
          const replaced = await replaceLicenseKeyByAdmin(licenseId, body, adminUser, licenseDeps);
          if (!replaced.success) {
            return writeError(headers, replaced.status, replaced.error, replaced.code);
          }
          return writeJson(headers, 200, {
            success: true,
            message: `License key replaced successfully for ${replaced.license.customerName}. Old key invalidated; new key active.`,
            generatedKey: replaced.generatedKey,
            license: sanitizeLicenseForResponse(replaced.license),
          });
        }

        if (action === 'revoke') {
          const revoked = await revokeLicense(licenseId, body, adminUser, licenseDeps);
          if (!revoked.success) {
            return writeError(headers, revoked.status, revoked.error, revoked.code);
          }
          return writeJson(headers, 200, {
            success: true,
            message: `License ${revoked.license.maskedKey} has been revoked.`,
            license: sanitizeLicenseForResponse(revoked.license),
          });
        }

        return writeError(
          headers,
          400,
          'Invalid license action. Supported actions: "reveal", "rebind", "unbind", "restore_device", "replace_key", "revoke".'
        );
      }

      // DELETE /api/admin/licenses/:id (Strictly revoked licenses only; admin JWT + CSRF enforced above)
      if (method === 'DELETE') {
        const deleted = await deleteRevokedLicenseByAdmin(licenseId, adminUser, licenseDeps);
        if (!deleted.success) {
          return writeError(
            headers,
            deleted.status,
            deleted.error || 'Failed to delete revoked license.',
            deleted.code
          );
        }
        return writeJson(headers, 200, {
          success: true,
          deletedLicenseId: deleted.deletedLicenseId,
          message: `Revoked license ${deleted.maskedKey || deleted.deletedLicenseId} has been deleted from License Management and the customer dashboard.`,
        });
      }

      return writeError(headers, 405, `Method ${method} Not Allowed on /api/admin/licenses/:id.`);
    }

    return null;
  } catch (err) {
    if (err instanceof AdminAuthConfigurationError) {
      return writeError(headers, err.status, err.message, err.code);
    }
    if (err instanceof EntitlementSigningConfigurationError) {
      return writeError(headers, err.status, err.message, err.code);
    }
    if (err instanceof WorkerLicenseStorageError) {
      return writeError(headers, 503, err.message, err.code);
    }
    if (err instanceof WorkerReleaseStorageError) {
      return writeError(headers, 503, err.message, err.code);
    }
    if (err instanceof GitHubReleasesError) {
      return writeError(headers, err.status, err.message, err.code);
    }
    throw err;
  }
}
