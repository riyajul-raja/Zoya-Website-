/**
 * Cloudflare Worker Public Release & Device Registration HTTP handlers:
 * - GET     /api/releases/latest
 * - GET     /api/releases/manifest
 * - GET/HEAD /api/releases/download
 * - POST    /api/devices/register
 * - OPTIONS for public CORS
 */

import { registerFcmDeviceToken } from '../fcm/service';
import type { WorkerRequestContext } from '../types';
import { OFFICIAL_ZOYA_PACKAGE } from './apkParser';
import { GitHubReleasesError, resolveGitHubAssetRedirectUrl } from './githubReleases';
import { WorkerR2StorageError, resolveR2DownloadResponse } from './r2Storage';
import {
  type ReleaseManifest,
  type ReleaseMetadata,
  WorkerReleaseStorageError,
  getLatestPublishedRelease,
  getReleaseById,
  resolveReleaseBinaryVerified,
  sanitizePublicReleaseForResponse,
} from './storage';

export const PUBLIC_RELEASE_CACHE_CONTROL =
  'public, max-age=30, s-maxage=60, stale-while-revalidate=120';

const PUBLIC_RELEASE_PATHS = new Set([
  '/api/releases/latest',
  '/api/releases/manifest',
  '/api/releases/download',
  '/api/devices/register',
]);

function applyPublicCorsHeaders(headers: Headers): void {
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  headers.set(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, x-filename, Accept, X-Requested-With'
  );
  headers.set('X-Content-Type-Options', 'nosniff');
}

function writeJson(
  headers: Headers,
  status: number,
  body: unknown,
  cacheControl = 'no-store, no-cache, must-revalidate'
): Response {
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.set('Cache-Control', cacheControl);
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
  if (new TextEncoder().encode(rawText).byteLength > 1024 * 1024) {
    throw new Error('Request body too large');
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

export async function handleWorkerReleaseRoutes(
  context: WorkerRequestContext
): Promise<Response | null> {
  const { request, env, url, pathname, method, services, fetchFn, nowMsFn } = context;

  const isPublicPrefix =
    pathname === '/api/releases' ||
    pathname.startsWith('/api/releases/') ||
    pathname === '/api/devices' ||
    pathname.startsWith('/api/devices/');
  if (!isPublicPrefix) {
    return null;
  }

  if (method !== 'OPTIONS' && !PUBLIC_RELEASE_PATHS.has(pathname)) {
    return null;
  }

  const headers = new Headers();
  applyPublicCorsHeaders(headers);

  if (method === 'OPTIONS') {
    return new Response(null, { status: 204, headers });
  }

  try {
    // 1. GET /api/releases/latest
    if (pathname === '/api/releases/latest') {
      if (method !== 'GET') {
        return writeError(headers, 405, `Method ${method} Not Allowed. Expected GET.`);
      }

      const latest = await getLatestPublishedRelease(services.firestore);
      if (!latest) {
        return writeJson(
          headers,
          200,
          {
            published: false,
            message: 'No official APK release has been published yet.',
          },
          PUBLIC_RELEASE_CACHE_CONTROL
        );
      }

      const binaryVerified = await resolveReleaseBinaryVerified(
        services.firestore,
        latest,
        context.r2Bucket
      );
      return writeJson(
        headers,
        200,
        {
          published: true,
          release: sanitizePublicReleaseForResponse(latest, binaryVerified),
        },
        PUBLIC_RELEASE_CACHE_CONTROL
      );
    }

    // 2. GET /api/releases/manifest
    if (pathname === '/api/releases/manifest') {
      if (method !== 'GET') {
        return writeError(headers, 405, `Method ${method} Not Allowed. Expected GET.`);
      }

      const latest = await getLatestPublishedRelease(services.firestore);
      if (!latest) {
        return writeJson(
          headers,
          404,
          { error: 'No published releases found' },
          PUBLIC_RELEASE_CACHE_CONTROL
        );
      }

      const manifest: ReleaseManifest = {
        applicationId: latest.applicationId || OFFICIAL_ZOYA_PACKAGE,
        latestRelease: {
          versionName: latest.versionName,
          versionCode: latest.versionCode,
          downloadUrl: latest.downloadUrl,
          sha256: latest.sha256,
          fileSize: latest.fileSize,
          fileSizeFormatted: latest.fileSizeFormatted,
          minAndroidVersion: latest.minAndroidVersion,
          minSdkVersion: latest.minSdkVersion ?? null,
          targetSdkVersion: latest.targetSdkVersion ?? null,
          releaseDate: latest.releaseDate,
          releaseNotes: latest.releaseNotes,
        },
        publishedAt: latest.publishedAt || latest.createdAt,
      };

      return writeJson(headers, 200, manifest, PUBLIC_RELEASE_CACHE_CONTROL);
    }

    // 3. GET / HEAD /api/releases/download
    if (pathname === '/api/releases/download') {
      if (method !== 'GET' && method !== 'HEAD') {
        return writeError(headers, 405, `Method ${method} Not Allowed. Expected GET or HEAD.`);
      }

      const releaseId = url.searchParams.get('id');
      let targetRelease: ReleaseMetadata | null = null;

      if (releaseId) {
        targetRelease = await getReleaseById(services.firestore, releaseId);
      } else {
        targetRelease = await getLatestPublishedRelease(services.firestore);
      }

      if (!targetRelease || !targetRelease.isPublished) {
        return writeError(headers, 404, 'Release not found.');
      }

      // 1. Primary Cloudflare Free-tier path: R2-backed release (302 redirect or zero-copy stream)
      const r2ObjectKey =
        typeof targetRelease.r2ObjectKey === 'string' ? targetRelease.r2ObjectKey.trim() : '';
      if (targetRelease.storageBackend === 'r2' || r2ObjectKey) {
        return await resolveR2DownloadResponse({
          release: targetRelease,
          method: method === 'HEAD' ? 'HEAD' : 'GET',
          env,
          bucket: context.r2Bucket,
          headers,
          nowMs: nowMsFn(),
        });
      }

      // 2. Preserved existing GitHub Releases path (302 redirect to GitHub CDN asset)
      const githubDownloadUrl =
        typeof targetRelease.githubDownloadUrl === 'string'
          ? targetRelease.githubDownloadUrl.trim()
          : '';
      if (githubDownloadUrl.startsWith('https://')) {
        const redirectLocation = await resolveGitHubAssetRedirectUrl(
          githubDownloadUrl,
          method === 'HEAD' ? 'HEAD' : 'GET',
          {
            env,
            fetchFn,
            adapterOverride: context.githubAdapter,
          }
        );

        headers.set('Location', redirectLocation);
        headers.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
        headers.set('X-Content-Type-Options', 'nosniff');
        return new Response(null, { status: 302, headers });
      }

      // 3. Safe non-crashing legacy Firestore apk_chunks fallback:
      // Never reassemble 55+ Firestore chunks in Cloudflare Worker Free-tier RAM/CPU.
      // Existing v1.0.2 APK clients remain served by https://zoyalive.vercel.app.
      return writeJson(
        headers,
        410,
        {
          success: false,
          code: 'LEGACY_FIRESTORE_CHUNK_DOWNLOAD_UNSUPPORTED_ON_WORKER',
          error:
            'This legacy release binary is stored only in Firestore apk_chunks and is not reassembled on Cloudflare Workers Free tier. Re-upload via R2 or download from the legacy Vercel origin.',
          legacyDownloadUrl: `https://zoyalive.vercel.app/api/releases/download?id=${encodeURIComponent(
            targetRelease.id
          )}`,
        },
        'no-store, no-cache, must-revalidate'
      );
    }

    // 4. POST /api/devices/register
    if (pathname === '/api/devices/register') {
      if (method !== 'POST') {
        return writeError(headers, 405, `Method ${method} Not Allowed. Expected POST.`);
      }

      let body: {
        token?: unknown;
        platform?: unknown;
        applicationId?: unknown;
        appVersion?: unknown;
        versionCode?: unknown;
      } = {};
      try {
        body = await parseJsonBody(request);
      } catch (err) {
        return writeError(headers, 400, err instanceof Error ? err.message : 'Invalid JSON body.');
      }

      if (!body.token || typeof body.token !== 'string' || body.token.trim().length < 20) {
        return writeError(headers, 400, 'Valid FCM registration token is required.');
      }

      const { deviceId } = await registerFcmDeviceToken(
        services.firestore,
        {
          token: body.token,
          platform: typeof body.platform === 'string' && body.platform ? body.platform : 'android',
          applicationId:
            typeof body.applicationId === 'string' && body.applicationId
              ? body.applicationId
              : OFFICIAL_ZOYA_PACKAGE,
          appVersion: typeof body.appVersion === 'string' ? body.appVersion : undefined,
          versionCode: typeof body.versionCode === 'number' ? body.versionCode : undefined,
        },
        nowMsFn()
      );

      return writeJson(headers, 200, {
        success: true,
        deviceId,
        message: 'Android device registered for Zoya release notifications.',
      });
    }
  } catch (err) {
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

  return null;
}
