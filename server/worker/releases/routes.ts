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
import { GitHubReleasesError, streamGitHubReleaseAsset } from './githubReleases';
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

const RELEASE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isValidReleaseId(id: string): boolean {
  if (!id || id.length > 128 || id.includes('..')) {
    return false;
  }
  return RELEASE_ID_PATTERN.test(id);
}

function sanitizeDownloadFilename(fileName: string | undefined, versionName: string | undefined): string {
  const rawBase = String(fileName || '').trim().split(/[/\\]/).pop() || '';
  const cleaned = rawBase.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^_+/, '');
  if (cleaned && cleaned.toLowerCase().endsWith('.apk')) {
    return cleaned;
  }
  const safeVersion = String(versionName || 'latest')
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '-');
  return `zoya-assistant-${safeVersion || 'latest'}.apk`;
}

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

      const binaryVerified = await resolveReleaseBinaryVerified(services.firestore, latest);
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

      const hasExplicitId = url.searchParams.has('id');
      const rawReleaseId = hasExplicitId ? (url.searchParams.get('id') || '').trim() : '';
      let targetRelease: ReleaseMetadata | null = null;

      if (hasExplicitId) {
        if (!isValidReleaseId(rawReleaseId)) {
          return writeError(
            headers,
            400,
            'Invalid release ID format.',
            'INVALID_RELEASE_ID'
          );
        }
        targetRelease = await getReleaseById(services.firestore, rawReleaseId);
      } else {
        targetRelease = await getLatestPublishedRelease(services.firestore);
      }

      if (!targetRelease || !targetRelease.isPublished) {
        return writeError(headers, 404, 'Release not found.', 'RELEASE_NOT_FOUND');
      }

      const githubDownloadUrl =
        typeof targetRelease.githubDownloadUrl === 'string'
          ? targetRelease.githubDownloadUrl.trim()
          : '';
      const githubAssetId =
        typeof targetRelease.githubAssetId === 'number' &&
        Number.isInteger(targetRelease.githubAssetId) &&
        targetRelease.githubAssetId > 0
          ? targetRelease.githubAssetId
          : undefined;

      // Never reassemble legacy Firestore apk_chunks in Cloudflare Worker RAM/CPU,
      // and never redirect to retired legacy origins.
      if (!githubDownloadUrl && !githubAssetId) {
        return writeJson(
          headers,
          410,
          {
            success: false,
            code: 'LEGACY_FIRESTORE_CHUNK_DOWNLOAD_UNSUPPORTED_ON_WORKER',
            error:
              'This release does not have a GitHub Releases APK asset (stored only in legacy Firestore apk_chunks) and cannot be served by Cloudflare Workers. Migrate or re-upload the release via GitHub Releases.',
            releaseId: targetRelease.id,
          },
          'no-store, no-cache, must-revalidate'
        );
      }

      const streamResult = await streamGitHubReleaseAsset(
        {
          githubDownloadUrl: githubDownloadUrl || undefined,
          githubAssetId,
          method: method === 'HEAD' ? 'HEAD' : 'GET',
          rangeHeader: request.headers.get('range'),
        },
        {
          env,
          fetchFn,
          adapterOverride: context.githubAdapter,
        }
      );

      const safeFilename = sanitizeDownloadFilename(
        targetRelease.fileName,
        targetRelease.versionName
      );
      headers.set('Content-Type', 'application/vnd.android.package-archive');
      headers.set('Content-Disposition', `attachment; filename="${safeFilename}"`);
      headers.set('Accept-Ranges', streamResult.acceptRanges || 'bytes');
      headers.set(
        'Cache-Control',
        hasExplicitId ? 'public, max-age=300' : 'no-store, no-cache, must-revalidate'
      );
      headers.set('X-Content-Type-Options', 'nosniff');
      headers.set('X-Release-Id', targetRelease.id);
      if (targetRelease.versionName) {
        headers.set('X-Release-Version', targetRelease.versionName);
      }
      if (targetRelease.sha256) {
        headers.set('X-Release-Sha256', targetRelease.sha256);
      }
      if (streamResult.etag) {
        headers.set('ETag', streamResult.etag);
      } else if (targetRelease.sha256) {
        headers.set('ETag', `"${targetRelease.sha256}"`);
      }

      if (streamResult.contentLength && /^\d+$/.test(streamResult.contentLength.trim())) {
        headers.set('Content-Length', streamResult.contentLength.trim());
      } else if (
        streamResult.status === 200 &&
        typeof targetRelease.fileSize === 'number' &&
        Number.isInteger(targetRelease.fileSize) &&
        targetRelease.fileSize > 0
      ) {
        headers.set('Content-Length', String(targetRelease.fileSize));
      }

      if (streamResult.status === 206 && streamResult.contentRange) {
        headers.set('Content-Range', streamResult.contentRange);
      }

      headers.set(
        'Access-Control-Expose-Headers',
        'Content-Disposition, Content-Length, Content-Range, Accept-Ranges, ETag, X-Release-Id, X-Release-Version, X-Release-Sha256'
      );

      return new Response(method === 'HEAD' ? null : streamResult.body, {
        status: streamResult.status,
        headers,
      });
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
    if (err instanceof GitHubReleasesError) {
      return writeError(headers, err.status, err.message, err.code);
    }
    throw err;
  }

  return null;
}
