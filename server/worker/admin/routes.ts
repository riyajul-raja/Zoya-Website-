/**
 * Cloudflare Worker Admin API HTTP handlers:
 * - POST   /api/admin/login
 * - GET    /api/admin/session
 * - POST   /api/admin/logout
 * - GET    /api/admin/github-test | /api/admin/releases/github-test | /api/admin/releases?action=github-test
 * - GET    /api/admin/releases
 * - DELETE /api/admin/releases | /api/admin/releases/:id
 * - GET    /api/admin/upload?phase=capabilities | phase=r2-status
 * - POST   /api/admin/upload?phase=r2-init | r2-part-url | r2-part-complete | r2-complete | r2-abort
 * - POST   /api/admin/publish (R2-verified + metadata-only GitHub tag sync + Firestore atomic lock)
 * - POST   /api/admin/notify (topic-first FCM broadcast)
 * - GET/POST/PATCH /api/admin/licenses* (POST-only on /api/admin/licenses/:id/key)
 */

import { verifySameOriginRequest } from '../auth/userAuth';
import {
  getFcmStatus,
  getFcmTopic,
  isStagingProductionTopicBlocked,
  sendManualPushNotification,
  sendReleasePushNotification,
  validateAndSanitizeManualNotification,
} from '../fcm/service';
import {
  computeLicenseStats,
  createLifetimeLicense,
  getAllLicenses,
  getLicenseById,
  rebindLicenseDeviceByAdmin,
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
  GitHubReleasesError,
  assertStagingGitHubTargetAllowed,
  finalizeGitHubReleasePublication,
  getGitHubReleasesConfig,
  revertGitHubReleaseToDraft,
  syncMetadataOnlyGitHubDraftRelease,
  verifyGitHubReleasesConnectionReadOnly,
} from '../releases/githubReleases';
import {
  R2_DEFAULT_PART_SIZE,
  R2_MAX_APK_FILE_SIZE,
  R2_MAX_PART_SIZE,
  R2_MIN_PART_SIZE,
  R2_PRESIGN_TTL_SECONDS,
  WorkerR2StorageError,
  abortR2UploadSession,
  completeAndVerifyR2MultipartUpload,
  createR2PresignedPartUploadUrl,
  getR2StorageConfig,
  getR2UploadSessionStatus,
  initR2MultipartUploadSession,
  recordR2UploadedPart,
  verifyR2ReleaseObjectForPublish,
} from '../releases/r2Storage';
import {
  type ReleaseMetadata,
  WorkerReleaseStorageError,
  acquireReleasePublishLock,
  deleteRelease,
  getAllReleases,
  getLatestPublishedRelease,
  getReleaseById,
  releaseReleasePublishLock,
  resolveReleaseBinaryVerified,
  saveRelease,
  updateReleaseGitHubMetadata,
  updateReleaseNotificationMetadata,
} from '../releases/storage';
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
  const { request, env, url, pathname, method, services, fetchFn, customFetchFn, nowMsFn, r2Bucket } =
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
          binaryVerified: await resolveReleaseBinaryVerified(services.firestore, r, r2Bucket),
        }))
      );

      return writeJson(
        headers,
        200,
        { success: true, releases: enriched, fcmStatus },
        'no-store, no-cache, must-revalidate, private'
      );
    }

    // 6. GET /api/admin/upload (capabilities | r2-status | disabled legacy status)
    if (pathname === '/api/admin/upload' && method === 'GET') {
      const phase = (url.searchParams.get('phase') || '').trim();

      if (phase === 'capabilities') {
        const r2Config = getR2StorageConfig(env, r2Bucket);
        const r2Ready = r2Config.bucketBindingAvailable && r2Config.presignConfigured;
        return writeJson(headers, 200, {
          success: true,
          uploadMode: r2Ready ? 'r2_multipart' : 'r2_unconfigured',
          r2Configured: r2Ready,
          minPartSize: R2_MIN_PART_SIZE,
          defaultPartSize: R2_DEFAULT_PART_SIZE,
          maxPartSize: R2_MAX_PART_SIZE,
          maxFileSize: R2_MAX_APK_FILE_SIZE,
          presignTtlSeconds: R2_PRESIGN_TTL_SECONDS,
        });
      }

      if (phase === 'r2-status') {
        if (!services.firestore) {
          return writeError(
            headers,
            503,
            'Persistent storage (Cloud Firestore) is unavailable.',
            'STORAGE_UNAVAILABLE'
          );
        }
        const uploadSessionId = (url.searchParams.get('uploadSessionId') || '').trim();
        if (!uploadSessionId) {
          return writeError(headers, 400, 'uploadSessionId is required.');
        }
        const session = await getR2UploadSessionStatus({
          firestore: services.firestore,
          ownerEmail: adminUser.email,
          uploadSessionId,
        });
        return writeJson(headers, 200, {
          success: true,
          session,
        });
      }

      if (phase === 'status') {
        return writeError(
          headers,
          410,
          'Legacy Firestore chunk uploads are disabled on Cloudflare Workers Free tier. Use direct-to-R2 multipart upload (?phase=r2-init).',
          'LEGACY_FIRESTORE_UPLOAD_DISABLED_ON_CLOUDFLARE'
        );
      }

      return writeError(headers, 400, 'Unsupported GET upload phase.');
    }

    // 7. POST /api/admin/upload (Direct-to-Cloudflare-R2 Multipart Upload Protocol)
    if (pathname === '/api/admin/upload' && method === 'POST') {
      const phase = (url.searchParams.get('phase') || '').trim();

      if (
        phase === 'r2-init' ||
        phase === 'r2-part-url' ||
        phase === 'r2-part-complete' ||
        phase === 'r2-complete' ||
        phase === 'r2-abort'
      ) {
        if (!services.firestore) {
          return writeError(
            headers,
            503,
            'Persistent storage (Cloud Firestore) is unavailable.',
            'STORAGE_UNAVAILABLE'
          );
        }
        if (!r2Bucket) {
          return writeError(
            headers,
            503,
            'Cloudflare R2 APK_BUCKET binding is not configured on this Worker.',
            'R2_STORAGE_NOT_CONFIGURED'
          );
        }

        let body: Record<string, any> = {};
        try {
          body = await parseJsonBody<Record<string, any>>(request);
        } catch (err) {
          return writeError(headers, 400, err instanceof Error ? err.message : 'Invalid JSON body.');
        }

        if (phase === 'r2-init') {
          const result = await initR2MultipartUploadSession({
            firestore: services.firestore,
            bucket: r2Bucket,
            env,
            ownerEmail: adminUser.email,
            fileName: typeof body.fileName === 'string' ? body.fileName : '',
            fileSize: Number(body.fileSize),
            sha256: typeof body.sha256 === 'string' ? body.sha256 : '',
            requestedPartSize:
              body.partSize !== undefined ? Number(body.partSize) : undefined,
            existingSessionId:
              typeof body.uploadSessionId === 'string' ? body.uploadSessionId.trim() : undefined,
            nowMs: nowMsFn(),
          });

          return writeJson(headers, 200, {
            success: true,
            resumed: result.resumed,
            session: result.session,
          });
        }

        if (phase === 'r2-part-url') {
          const signed = await createR2PresignedPartUploadUrl({
            firestore: services.firestore,
            env,
            bucket: r2Bucket,
            ownerEmail: adminUser.email,
            uploadSessionId: typeof body.uploadSessionId === 'string' ? body.uploadSessionId.trim() : '',
            partNumber: Number(body.partNumber),
            partSize: Number(body.partSize),
            partSha256: typeof body.partSha256 === 'string' ? body.partSha256 : '',
            nowMs: nowMsFn(),
          });

          return writeJson(headers, 200, {
            success: true,
            ...signed,
          });
        }

        if (phase === 'r2-part-complete') {
          const session = await recordR2UploadedPart({
            firestore: services.firestore,
            ownerEmail: adminUser.email,
            uploadSessionId: typeof body.uploadSessionId === 'string' ? body.uploadSessionId.trim() : '',
            partNumber: Number(body.partNumber),
            etag: typeof body.etag === 'string' ? body.etag : '',
            size: Number(body.size),
            partSha256: typeof body.partSha256 === 'string' ? body.partSha256 : '',
            nowMs: nowMsFn(),
          });

          return writeJson(headers, 200, {
            success: true,
            session,
          });
        }

        if (phase === 'r2-abort') {
          const aborted = await abortR2UploadSession({
            firestore: services.firestore,
            bucket: r2Bucket,
            ownerEmail: adminUser.email,
            uploadSessionId: typeof body.uploadSessionId === 'string' ? body.uploadSessionId.trim() : '',
            nowMs: nowMsFn(),
          });

          return writeJson(headers, 200, {
            success: true,
            ...aborted,
          });
        }

        // phase === 'r2-complete'
        const latestPublished = await getLatestPublishedRelease(services.firestore);
        try {
          const verified = await completeAndVerifyR2MultipartUpload({
            firestore: services.firestore,
            bucket: r2Bucket,
            ownerEmail: adminUser.email,
            uploadSessionId: typeof body.uploadSessionId === 'string' ? body.uploadSessionId.trim() : '',
            clientSha256: typeof body.sha256 === 'string' ? body.sha256 : undefined,
            clientCompositeSha256:
              typeof body.compositeSha256 === 'string' ? body.compositeSha256 : undefined,
            partsFromClient: Array.isArray(body.parts) ? body.parts : undefined,
            latestPublishedVersionCode: latestPublished ? latestPublished.versionCode : null,
            nowMs: nowMsFn(),
          });

          const ts = nowMsFn();
          const draftId = `rel_${ts}_${Math.random().toString(36).substring(2, 7)}`;
          const downloadUrl = `/api/releases/download?id=${draftId}`;
          const nowIso = new Date(ts).toISOString();

          const newDraft: ReleaseMetadata = {
            id: draftId,
            versionName: verified.apkMeta.versionName,
            versionCode: verified.apkMeta.versionCode,
            applicationId: verified.apkMeta.packageName,
            fileName: verified.session.fileName,
            fileSize: verified.apkMeta.fileSize,
            fileSizeFormatted: verified.apkMeta.fileSizeFormatted,
            sha256: verified.session.expectedSha256,
            storageKey: verified.session.storageKey,
            storagePath: `r2://${verified.session.r2BucketName}/${verified.session.r2ObjectKey}`,
            storageBackend: 'r2',
            r2ObjectKey: verified.session.r2ObjectKey,
            r2BucketName: verified.session.r2BucketName,
            r2Etag: verified.r2Object.etag,
            r2CompositeSha256: verified.compositeSha256,
            r2PartCount: verified.session.totalParts,
            binaryVerified: true,
            downloadUrl,
            releaseDate: '',
            releaseNotes: '',
            minAndroidVersion: verified.apkMeta.minAndroidVersion,
            minSdkVersion: verified.apkMeta.minSdkVersion,
            targetSdkVersion: verified.apkMeta.targetSdkVersion,
            targetAndroidVersion: verified.apkMeta.targetAndroidVersion,
            isPublished: false,
            createdAt: nowIso,
            updatedAt: nowIso,
          };

          await saveRelease(services.firestore, newDraft, ts);

          return writeJson(headers, 201, {
            success: true,
            message:
              'APK uploaded directly to Cloudflare R2, inspected via range reads, and verified. Ready for release publication.',
            draft: newDraft,
            verification: {
              storageBackend: 'r2',
              bytesReadForInspection: verified.totalBytesReadForInspection,
              r2PartCount: verified.session.totalParts,
              compositeSha256: verified.compositeSha256,
            },
          });
        } catch (err) {
          if (err instanceof WorkerR2StorageError && err.code === 'INCOMPLETE_OR_CORRUPTED_PARTS') {
            return writeJson(headers, err.status, {
              success: false,
              code: err.code,
              error: err.message,
              missingParts: (err as any).missingParts || [],
            });
          }
          throw err;
        }
      }

      // Explicitly disable legacy Firestore chunk/single-request upload on Cloudflare Workers
      return writeError(
        headers,
        410,
        'Legacy Firestore chunk upload/reassembly is disabled on Cloudflare Workers Free tier. Upload APKs directly to Cloudflare R2 using ?phase=r2-init.',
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

      // Staging safety guard: never allow staging to publish to production GitHub repo or FCM topic
      const zoyaEnv = String(env.ZOYA_ENVIRONMENT || '').trim().toLowerCase();
      if (zoyaEnv === 'staging') {
        assertStagingGitHubTargetAllowed(env);
        const targetTopic = getFcmTopic(env);
        if (isStagingProductionTopicBlocked(env, targetTopic)) {
          return writeError(
            headers,
            403,
            'Staging safety guard: refusing to publish with production FCM topic "zoya_releases". Set FCM_RELEASE_TOPIC=zoya_releases_staging.',
            'STAGING_PRODUCTION_TOPIC_BLOCKED'
          );
        }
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

        const isR2Draft = Boolean(
          draft.storageBackend === 'r2' ||
            (typeof draft.r2ObjectKey === 'string' && draft.r2ObjectKey.trim().length > 0)
        );
        if (!isR2Draft) {
          return writeError(
            headers,
            410,
            'Cannot publish legacy Firestore-chunk draft on Cloudflare Workers Free tier (27+ MB chunk reassembly exceeds Free-tier limits). Please re-upload the APK via Direct R2 Upload.',
            'LEGACY_FIRESTORE_PUBLISH_UNSUPPORTED_ON_WORKER'
          );
        }

        // Step 1: Zero-buffering R2 object verification (head + 4-byte PK\x03\x04 magic check)
        const r2Check = await verifyR2ReleaseObjectForPublish(r2Bucket, draft);
        if (!r2Check.verified) {
          return writeError(
            headers,
            400,
            `Cannot publish release: ${r2Check.reason || 'R2 APK object failed verification.'}`,
            'R2_BINARY_VERIFICATION_FAILED'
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
        const ghConfig = getGitHubReleasesConfig(env);
        const shouldSyncGitHubMetadata = Boolean(context.githubAdapter || ghConfig.configured);
        const ghDeps = {
          env,
          fetchFn,
          adapterOverride: context.githubAdapter,
        };

        let syncedGitHubReleaseId: number | undefined = draft.githubReleaseId;
        let syncedGitHubTagName: string | undefined = draft.githubTagName;
        let githubPublishedLive = false;

        // Step 2: Optional metadata-only GitHub Release tag sync (0 APK bytes through Worker!)
        if (shouldSyncGitHubMetadata) {
          try {
            const ghSync = await syncMetadataOnlyGitHubDraftRelease(
              {
                versionName,
                versionCode,
                expectedFileSize: r2Check.size,
                sha256: draft.sha256,
                releaseNotes: cleanReleaseNotes,
                existingGitHubReleaseId: draft.githubReleaseId ?? null,
              },
              ghDeps
            );
            syncedGitHubReleaseId = ghSync.githubReleaseId;
            syncedGitHubTagName = ghSync.githubTagName;

            // Write-ahead GitHub release checkpoint while keeping isPublished: false
            await updateReleaseGitHubMetadata(
              services.firestore,
              draft.id,
              {
                githubReleaseId: ghSync.githubReleaseId,
                githubTagName: ghSync.githubTagName,
                storageBackend: 'r2',
              },
              nowMsFn()
            );

            await finalizeGitHubReleasePublication(ghSync.githubReleaseId, ghDeps);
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
                : 'Failed to synchronize release metadata with GitHub Releases.'
            );
          }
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
          fileSize: r2Check.size,
          releaseNotes: cleanReleaseNotes,
          releaseDate: serverReleaseDate,
          isPublished: true,
          binaryVerified: true,
          storageBackend: 'r2',
          r2ObjectKey: r2Check.r2ObjectKey,
          r2Etag: r2Check.etag || draft.r2Etag,
          ...(syncedGitHubReleaseId ? { githubReleaseId: syncedGitHubReleaseId } : {}),
          ...(syncedGitHubTagName ? { githubTagName: syncedGitHubTagName } : {}),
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
          if (githubPublishedLive && syncedGitHubReleaseId) {
            await revertGitHubReleaseToDraft(syncedGitHubReleaseId, ghDeps);
          }
          console.error(
            'Firestore commit failed during release publish; rolled back external state:',
            lastFirestoreErr
          );
          return writeError(
            headers,
            503,
            'Failed to commit published release state to Cloud Firestore. External release state was safely reverted to draft; please retry.',
            'STORAGE_UNAVAILABLE'
          );
        }

        // Step 4: Trigger topic-first idempotent FCM push notification ONLY after Firestore commit
        const notificationResult = await sendReleasePushNotification(updatedRelease, {
          firestore: services.firestore,
          env,
          fetchFn: customFetchFn,
          nowMsFn,
          r2Bucket,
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

      const deleted = await deleteRelease(services.firestore, id, r2Bucket);
      if (!deleted) {
        return writeError(headers, 404, 'Release not found.');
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
          r2Bucket,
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
          code: 'STAGING_PRODUCTION_TOPIC_BLOCKED',
          error: result.reason || 'Notification blocked by staging safety guard.',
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
          'Invalid license action. Supported actions: "reveal", "rebind", "unbind", "restore_device", "revoke".'
        );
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
    if (err instanceof WorkerR2StorageError) {
      return writeError(headers, err.status, err.message, err.code);
    }
    if (err instanceof GitHubReleasesError) {
      return writeError(headers, err.status, err.message, err.code);
    }
    throw err;
  }
}
