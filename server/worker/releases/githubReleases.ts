/**
 * Cloudflare Workers GitHub Releases client for Zoya APK distribution.
 * Preserves owner `riyajul-raja`, repo `Zoya-Releases`, deterministic draft tag `v{versionName}-b{versionCode}`,
 * strict `state === 'uploaded' && size === expectedFileSize` verification, reverse compensation to draft,
 * direct download redirect resolution, read-only GitHub token check, and strict token redaction.
 */

import type { FetchLike } from '../firestore/auth';
import type { WorkerEnv } from '../types';
import {
  OFFICIAL_ZOYA_PACKAGE,
  type ExtractedApkMetadata,
  parseApkFromRangeReader,
} from './apkParser';

export const DEFAULT_GITHUB_RELEASES_OWNER = 'riyajul-raja';
export const DEFAULT_GITHUB_RELEASES_REPO = 'Zoya-Releases';
export const GITHUB_STREAM_MIN_APK_FILE_SIZE = 64;
export const GITHUB_STREAM_MAX_APK_FILE_SIZE = 100 * 1024 * 1024; // 100 MiB hard cap

export interface GitHubReleasesConfig {
  configured: boolean;
  owner: string;
  repo: string;
  token: string;
}

export interface GitHubAssetRecord {
  id: number;
  name: string;
  size: number;
  state: string;
  browser_download_url: string;
  content_type?: string;
}

export interface GitHubReleaseRecord {
  id: number;
  tag_name: string;
  name: string;
  draft: boolean;
  prerelease: boolean;
  html_url?: string;
  upload_url?: string;
  assets: GitHubAssetRecord[];
}

export interface GitHubPublishUploadInput {
  draftId: string;
  versionName: string;
  versionCode: number;
  fileName: string;
  expectedFileSize: number;
  sha256: string;
  releaseNotes?: string;
  apkBytes: Uint8Array;
  existingGitHubReleaseId?: number | null;
}

export interface GitHubPublishUploadResult {
  githubReleaseId: number;
  githubAssetId: number;
  githubTagName: string;
  githubAssetName: string;
  githubDownloadUrl: string;
  verifiedSize: number;
  reusedExistingAsset: boolean;
}

export interface GitHubStreamUploadInput {
  fileName: string;
  expectedFileSize: number;
  sha256: string;
  versionNameHint: string;
  versionCodeHint: number;
  releaseNotes?: string;
  bodyStream: ReadableStream<Uint8Array>;
  latestPublishedVersionCode?: number;
  latestPublishedVersionName?: string;
}

export interface GitHubStreamUploadResult {
  apkMeta: ExtractedApkMetadata;
  githubReleaseId: number;
  githubAssetId: number;
  githubTagName: string;
  githubAssetName: string;
  githubDownloadUrl: string;
  verifiedSize: number;
  totalBytesReadForInspection: number;
}

export interface GitHubDraftAssetVerificationResult {
  valid: boolean;
  githubReleaseId: number;
  githubAssetId: number;
  githubTagName: string;
  githubDownloadUrl: string;
  verifiedSize: number;
  reason?: string;
}

export interface GitHubReleasesAdapter {
  findReleaseById(releaseId: number): Promise<GitHubReleaseRecord | null>;
  findReleaseByTag(tagName: string): Promise<GitHubReleaseRecord | null>;
  createDraftRelease(params: {
    tagName: string;
    name: string;
    body: string;
  }): Promise<GitHubReleaseRecord>;
  deleteReleaseAsset(assetId: number): Promise<void>;
  uploadReleaseAsset(params: {
    releaseId: number;
    assetName: string;
    apkBytes: Uint8Array;
  }): Promise<GitHubAssetRecord>;
  uploadReleaseAssetStream?(params: {
    releaseId: number;
    assetName: string;
    bodyStream: ReadableStream<Uint8Array>;
    contentLength: number;
  }): Promise<GitHubAssetRecord>;
  resolveDraftAssetRangeUrl?(assetId: number): Promise<string>;
  readAssetByteRange?(rangeUrl: string, offset: number, length: number): Promise<Uint8Array>;
  setReleaseDraftState(releaseId: number, draft: boolean): Promise<GitHubReleaseRecord>;
  deleteRelease(releaseId: number, tagName?: string): Promise<void>;
  resolveDownloadRedirectUrl?(
    githubDownloadUrl: string,
    method: 'GET' | 'HEAD'
  ): Promise<string>;
}

export interface GitHubReleasesServiceDeps {
  env: Partial<WorkerEnv>;
  fetchFn?: FetchLike;
  adapterOverride?: GitHubReleasesAdapter | null;
}

export class GitHubReleasesError extends Error {
  public readonly status: number;
  public readonly code: string;

  constructor(message: string, status = 502, code = 'GITHUB_RELEASES_ERROR') {
    super(message);
    this.name = 'GitHubReleasesError';
    this.status = status;
    this.code = code;
  }
}

function stripSurroundingQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * Sanitizes any error text to guarantee GitHub Personal Access Tokens
 * are never leaked in logs or HTTP error responses.
 */
export function redactGitHubSecrets(message: string, token?: string): string {
  let clean = String(message || 'Unknown GitHub Releases error');
  if (token && token.length >= 4) {
    clean = clean.split(token).join('[REDACTED_GITHUB_TOKEN]');
  }
  return clean.replace(/gh[pousr]_[A-Za-z0-9_]+/g, '[REDACTED_GITHUB_TOKEN]');
}

export function getGitHubReleasesConfig(env: Partial<WorkerEnv>): GitHubReleasesConfig {
  const token = stripSurroundingQuotes(String(env.GITHUB_RELEASES_TOKEN || ''));
  const owner =
    stripSurroundingQuotes(String(env.GITHUB_RELEASES_OWNER || '')) ||
    DEFAULT_GITHUB_RELEASES_OWNER;
  const repo =
    stripSurroundingQuotes(String(env.GITHUB_RELEASES_REPO || '')) ||
    DEFAULT_GITHUB_RELEASES_REPO;

  const isPlaceholder =
    !token ||
    token.startsWith('CHANGE_ME') ||
    token === 'YOUR_GITHUB_TOKEN';

  return {
    configured: Boolean(!isPlaceholder && owner && repo),
    owner,
    repo,
    token: isPlaceholder ? '' : token,
  };
}

/**
 * Validates that a resolved GitHub asset or CDN redirect URL uses HTTPS and points
 * strictly to an allowlisted GitHub / GitHub CDN host (prevents SSRF / open redirects).
 */
export function isAllowedGitHubAssetUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.port && parsed.port !== '443') return false;

    const host = parsed.hostname.toLowerCase();
    if (!host || host === 'localhost' || /^[0-9.]+$/.test(host) || host.includes(':')) {
      return false;
    }

    if (
      host === 'github.com' ||
      host === 'api.github.com' ||
      host === 'uploads.github.com' ||
      host.endsWith('.github.com') ||
      host.endsWith('.githubusercontent.com') ||
      host.endsWith('.blob.core.windows.net') ||
      (host.startsWith('github-production-release-asset-') && host.endsWith('.s3.amazonaws.com'))
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Staging repository isolation guard: ALWAYS prevents a Cloudflare staging Worker
 * (`ZOYA_ENVIRONMENT=staging`) from mutating the production GitHub Releases repository
 * (`riyajul-raja/Zoya-Releases`), even for draft uploads or deletions.
 */
export function assertStagingGitHubRepoSafe(env: Partial<WorkerEnv>): void {
  const zoyaEnv = stripSurroundingQuotes(String(env.ZOYA_ENVIRONMENT || '')).toLowerCase();
  if (zoyaEnv !== 'staging') {
    return;
  }

  const cfg = getGitHubReleasesConfig(env);
  if (
    cfg.owner.toLowerCase() === DEFAULT_GITHUB_RELEASES_OWNER.toLowerCase() &&
    cfg.repo.toLowerCase() === DEFAULT_GITHUB_RELEASES_REPO.toLowerCase()
  ) {
    throw new GitHubReleasesError(
      `Staging safety guard: refusing to write from staging to production GitHub repository ${DEFAULT_GITHUB_RELEASES_OWNER}/${DEFAULT_GITHUB_RELEASES_REPO}. Configure an isolated GITHUB_RELEASES_REPO for staging.`,
      403,
      'STAGING_PRODUCTION_REPO_BLOCKED'
    );
  }
}

/**
 * Staging publish safety guard: prevents a Cloudflare staging Worker (`ZOYA_ENVIRONMENT=staging`)
 * from publishing releases unless `ALLOW_STAGING_RELEASE_PUBLISH=true` AND the target repo is isolated.
 */
export function assertStagingGitHubTargetAllowed(env: Partial<WorkerEnv>): void {
  const zoyaEnv = stripSurroundingQuotes(String(env.ZOYA_ENVIRONMENT || '')).toLowerCase();
  if (zoyaEnv !== 'staging') {
    return;
  }

  const allowPublish = stripSurroundingQuotes(
    String(env.ALLOW_STAGING_RELEASE_PUBLISH || '')
  ).toLowerCase();
  if (allowPublish !== 'true') {
    throw new GitHubReleasesError(
      'Staging safety guard: release publishing is disabled in staging (set ALLOW_STAGING_RELEASE_PUBLISH=true only against an isolated staging repo).',
      403,
      'STAGING_RELEASE_PUBLISH_BLOCKED'
    );
  }

  assertStagingGitHubRepoSafe(env);
}

export function buildGitHubReleaseTagName(versionName: string, versionCode: number): string {
  const cleanVersion = (versionName || '0.0.0')
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '-');
  return `v${cleanVersion}-b${Number(versionCode) || 0}`;
}

export function buildGitHubAssetFileName(versionName: string): string {
  const cleanVersion = (versionName || 'latest')
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '-');
  return `zoya-assistant-${cleanVersion}.apk`;
}

function buildGitHubHeaders(token: string, extra?: Record<string, string>): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'Zoya-Release-Manager/1.0',
    ...(extra || {}),
  };
}

function createLiveGitHubReleasesAdapter(
  config: GitHubReleasesConfig,
  fetchFn: FetchLike
): GitHubReleasesAdapter {
  const apiBase = `https://api.github.com/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}`;
  const uploadBase = `https://uploads.github.com/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}`;

  const parseGitHubJson = async (res: Response, context: string): Promise<any> => {
    const text = await res.text();
    let parsed: any = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }

    if (!res.ok) {
      const apiMsg =
        parsed && typeof parsed.message === 'string'
          ? parsed.message
          : `HTTP ${res.status}`;
      const safeMsg = redactGitHubSecrets(`${context} failed (${res.status}): ${apiMsg}`, config.token);
      const code =
        res.status === 401 || res.status === 403
          ? 'GITHUB_AUTH_FAILED'
          : 'GITHUB_API_ERROR';
      throw new GitHubReleasesError(safeMsg, 502, code);
    }
    return parsed;
  };

  return {
    async findReleaseById(releaseId: number): Promise<GitHubReleaseRecord | null> {
      if (!Number.isInteger(releaseId) || releaseId <= 0) return null;
      const res = await fetchFn(`${apiBase}/releases/${releaseId}`, {
        method: 'GET',
        headers: buildGitHubHeaders(config.token),
      });
      if (res.status === 404) {
        return null;
      }
      return (await parseGitHubJson(res, 'GitHub findReleaseById')) as GitHubReleaseRecord;
    },

    async findReleaseByTag(tagName: string): Promise<GitHubReleaseRecord | null> {
      if (!tagName) return null;
      const res = await fetchFn(`${apiBase}/releases?per_page=50`, {
        method: 'GET',
        headers: buildGitHubHeaders(config.token),
      });
      const list = await parseGitHubJson(res, 'GitHub listReleases');
      if (!Array.isArray(list)) {
        return null;
      }
      const match = list.find(
        (item: any) => item && typeof item.tag_name === 'string' && item.tag_name === tagName
      );
      return (match as GitHubReleaseRecord) || null;
    },

    async createDraftRelease(params: {
      tagName: string;
      name: string;
      body: string;
    }): Promise<GitHubReleaseRecord> {
      const res = await fetchFn(`${apiBase}/releases`, {
        method: 'POST',
        headers: buildGitHubHeaders(config.token, {
          'Content-Type': 'application/json; charset=utf-8',
        }),
        body: JSON.stringify({
          tag_name: params.tagName,
          name: params.name,
          body: params.body,
          draft: true,
          prerelease: false,
        }),
      });
      return (await parseGitHubJson(res, 'GitHub createDraftRelease')) as GitHubReleaseRecord;
    },

    async deleteReleaseAsset(assetId: number): Promise<void> {
      if (!Number.isInteger(assetId) || assetId <= 0) return;
      const res = await fetchFn(`${apiBase}/releases/assets/${assetId}`, {
        method: 'DELETE',
        headers: buildGitHubHeaders(config.token),
      });
      if (res.status === 404 || res.status === 204) {
        return;
      }
      await parseGitHubJson(res, 'GitHub deleteReleaseAsset');
    },

    async uploadReleaseAsset(params: {
      releaseId: number;
      assetName: string;
      apkBytes: Uint8Array;
    }): Promise<GitHubAssetRecord> {
      const url = `${uploadBase}/releases/${params.releaseId}/assets?name=${encodeURIComponent(params.assetName)}`;
      const bodyBuffer =
        params.apkBytes.byteOffset === 0 &&
        params.apkBytes.byteLength === params.apkBytes.buffer.byteLength &&
        params.apkBytes.buffer instanceof ArrayBuffer
          ? params.apkBytes.buffer
          : (params.apkBytes.buffer.slice(
              params.apkBytes.byteOffset,
              params.apkBytes.byteOffset + params.apkBytes.byteLength
            ) as ArrayBuffer);

      const res = await fetchFn(url, {
        method: 'POST',
        headers: buildGitHubHeaders(config.token, {
          'Content-Type': 'application/vnd.android.package-archive',
          'Content-Length': String(params.apkBytes.byteLength),
        }),
        body: bodyBuffer,
      });
      return (await parseGitHubJson(res, 'GitHub uploadReleaseAsset')) as GitHubAssetRecord;
    },

    async uploadReleaseAssetStream(params: {
      releaseId: number;
      assetName: string;
      bodyStream: ReadableStream<Uint8Array>;
      contentLength: number;
    }): Promise<GitHubAssetRecord> {
      const url = `${uploadBase}/releases/${params.releaseId}/assets?name=${encodeURIComponent(params.assetName)}`;
      const init: RequestInit & { duplex?: 'half' } = {
        method: 'POST',
        headers: buildGitHubHeaders(config.token, {
          'Content-Type': 'application/vnd.android.package-archive',
          'Content-Length': String(params.contentLength),
        }),
        body: params.bodyStream,
        duplex: 'half',
      };
      const res = await fetchFn(url, init);
      return (await parseGitHubJson(res, 'GitHub uploadReleaseAssetStream')) as GitHubAssetRecord;
    },

    async resolveDraftAssetRangeUrl(assetId: number): Promise<string> {
      if (!Number.isInteger(assetId) || assetId <= 0) {
        throw new GitHubReleasesError(
          'Invalid GitHub asset ID for range inspection.',
          400,
          'INVALID_GITHUB_ASSET_ID'
        );
      }
      const res = await fetchFn(`${apiBase}/releases/assets/${assetId}`, {
        method: 'GET',
        redirect: 'manual',
        headers: buildGitHubHeaders(config.token, {
          Accept: 'application/octet-stream',
        }),
      });
      const location = (res.headers.get('location') || '').trim();
      if (
        (res.status === 301 || res.status === 302 || res.status === 307 || res.status === 308) &&
        location &&
        isAllowedGitHubAssetUrl(location)
      ) {
        return location;
      }
      throw new GitHubReleasesError(
        redactGitHubSecrets(
          `Failed to resolve signed GitHub CDN URL for draft asset ${assetId} (HTTP ${res.status}).`,
          config.token
        ),
        502,
        'GITHUB_RANGE_URL_RESOLUTION_FAILED'
      );
    },

    async readAssetByteRange(
      rangeUrl: string,
      offset: number,
      length: number
    ): Promise<Uint8Array> {
      if (!isAllowedGitHubAssetUrl(rangeUrl)) {
        throw new GitHubReleasesError(
          'Refused to perform HTTP Range read against a non-allowlisted asset host.',
          502,
          'GITHUB_RANGE_HOST_BLOCKED'
        );
      }
      const safeOffset = Math.max(0, Math.floor(offset));
      const safeLength = Math.max(1, Math.floor(length));
      const endByte = safeOffset + safeLength - 1;

      const res = await fetchFn(rangeUrl, {
        method: 'GET',
        headers: {
          Range: `bytes=${safeOffset}-${endByte}`,
          'User-Agent': 'Zoya-Release-Verifier/1.0',
        },
      });

      if (res.status !== 206 && res.status !== 200) {
        throw new GitHubReleasesError(
          `GitHub asset HTTP Range read failed (HTTP ${res.status}) for bytes ${safeOffset}-${endByte}.`,
          502,
          'GITHUB_RANGE_READ_FAILED'
        );
      }

      const fullBuf = new Uint8Array(await res.arrayBuffer());
      if (res.status === 200) {
        return fullBuf.subarray(safeOffset, Math.min(fullBuf.byteLength, safeOffset + safeLength));
      }
      return fullBuf;
    },

    async setReleaseDraftState(releaseId: number, draft: boolean): Promise<GitHubReleaseRecord> {
      const res = await fetchFn(`${apiBase}/releases/${releaseId}`, {
        method: 'PATCH',
        headers: buildGitHubHeaders(config.token, {
          'Content-Type': 'application/json; charset=utf-8',
        }),
        body: JSON.stringify({
          draft,
          prerelease: false,
        }),
      });
      return (await parseGitHubJson(
        res,
        `GitHub setReleaseDraftState(draft=${draft})`
      )) as GitHubReleaseRecord;
    },

    async deleteRelease(releaseId: number, tagName?: string): Promise<void> {
      if (Number.isInteger(releaseId) && releaseId > 0) {
        const res = await fetchFn(`${apiBase}/releases/${releaseId}`, {
          method: 'DELETE',
          headers: buildGitHubHeaders(config.token),
        });
        if (!res.ok && res.status !== 404 && res.status !== 204) {
          await parseGitHubJson(res, 'GitHub deleteRelease');
        }
      }
      if (tagName) {
        try {
          await fetchFn(`${apiBase}/git/refs/tags/${encodeURIComponent(tagName)}`, {
            method: 'DELETE',
            headers: buildGitHubHeaders(config.token),
          });
        } catch {
          // Ignore tag ref cleanup error if tag was never created for draft
        }
      }
    },

    async resolveDownloadRedirectUrl(
      githubDownloadUrl: string,
      method: 'GET' | 'HEAD'
    ): Promise<string> {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2000);
      try {
        const res = await fetchFn(githubDownloadUrl, {
          method,
          redirect: 'manual',
          headers: {
            'User-Agent': 'Zoya-Download-Resolver/1.0',
          },
          signal: controller.signal,
        });
        const location = (res.headers.get('location') || '').trim();
        if (
          (res.status === 301 || res.status === 302 || res.status === 307 || res.status === 308) &&
          location &&
          isAllowedGitHubAssetUrl(location)
        ) {
          return location;
        }
      } catch {
        // Fall back to direct GitHub release asset URL on timeout or network error
      } finally {
        clearTimeout(timer);
      }
      return githubDownloadUrl;
    },
  };
}

export function getActiveGitHubReleasesAdapter(
  deps: GitHubReleasesServiceDeps
): GitHubReleasesAdapter {
  if (deps.adapterOverride) {
    return deps.adapterOverride;
  }

  const config = getGitHubReleasesConfig(deps.env);
  if (!config.configured) {
    throw new GitHubReleasesError(
      'Cannot publish release: GitHub Releases storage credentials (GITHUB_RELEASES_TOKEN) are not configured on the server.',
      503,
      'GITHUB_STORAGE_NOT_CONFIGURED'
    );
  }

  return createLiveGitHubReleasesAdapter(config, deps.fetchFn ?? ((...args) => fetch(...args)));
}

/**
 * Step 1 of Atomic GitHub Publish:
 * Resolves/creates draft release, cleans incomplete/size-mismatched starter assets,
 * reuses intact matching asset if already uploaded, uploads APK binary, and enforces
 * `asset.state === 'uploaded' && asset.size === expectedFileSize`.
 */
export async function uploadAndVerifyGitHubDraftReleaseAsset(
  input: GitHubPublishUploadInput,
  deps: GitHubReleasesServiceDeps
): Promise<GitHubPublishUploadResult> {
  const adapter = getActiveGitHubReleasesAdapter(deps);
  const tagName = buildGitHubReleaseTagName(input.versionName, input.versionCode);
  const assetName = buildGitHubAssetFileName(input.versionName);

  if (!input.apkBytes || input.apkBytes.byteLength <= 0) {
    throw new GitHubReleasesError(
      'Cannot upload empty APK buffer to GitHub Releases.',
      400,
      'INVALID_APK_BUFFER'
    );
  }
  if (input.expectedFileSize > 0 && input.apkBytes.byteLength !== input.expectedFileSize) {
    throw new GitHubReleasesError(
      `APK buffer size (${input.apkBytes.byteLength} bytes) does not match expected release size (${input.expectedFileSize} bytes).`,
      400,
      'APK_SIZE_MISMATCH'
    );
  }

  let release: GitHubReleaseRecord | null = null;
  if (input.existingGitHubReleaseId && input.existingGitHubReleaseId > 0) {
    release = await adapter.findReleaseById(input.existingGitHubReleaseId);
  }
  if (!release) {
    release = await adapter.findReleaseByTag(tagName);
  }

  if (!release) {
    const releaseBody = [
      `Official Zoya AI Assistant Android Release v${input.versionName} (build ${input.versionCode})`,
      `SHA-256: ${input.sha256}`,
      `Size: ${input.apkBytes.byteLength} bytes`,
      input.releaseNotes ? `\n${input.releaseNotes}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    release = await adapter.createDraftRelease({
      tagName,
      name: `Zoya AI Assistant v${input.versionName}`,
      body: releaseBody,
    });
  }

  const existingAssets = Array.isArray(release.assets) ? release.assets : [];
  let verifiedAsset: GitHubAssetRecord | null = null;
  let reusedExistingAsset = false;

  for (const asset of existingAssets) {
    if (!asset || typeof asset.id !== 'number') continue;
    const isSameAssetName = asset.name === assetName || asset.name.toLowerCase().endsWith('.apk');
    if (!isSameAssetName) continue;

    if (
      asset.name === assetName &&
      asset.state === 'uploaded' &&
      Number(asset.size) === input.apkBytes.byteLength &&
      typeof asset.browser_download_url === 'string' &&
      asset.browser_download_url.startsWith('https://')
    ) {
      verifiedAsset = asset;
      reusedExistingAsset = true;
    } else {
      await adapter.deleteReleaseAsset(asset.id);
    }
  }

  if (!verifiedAsset) {
    const uploaded = await adapter.uploadReleaseAsset({
      releaseId: release.id,
      assetName,
      apkBytes: input.apkBytes,
    });

    const actualSize = Number(uploaded?.size);
    const actualState = String(uploaded?.state || '');
    const downloadUrl = String(uploaded?.browser_download_url || '').trim();

    if (
      !uploaded ||
      actualState !== 'uploaded' ||
      actualSize !== input.apkBytes.byteLength ||
      !downloadUrl.startsWith('https://')
    ) {
      if (uploaded && typeof uploaded.id === 'number') {
        try {
          await adapter.deleteReleaseAsset(uploaded.id);
        } catch {
          // Ignore cleanup failure
        }
      }
      throw new GitHubReleasesError(
        `GitHub Releases asset verification failed: expected state="uploaded" and size=${input.apkBytes.byteLength}, got state="${actualState}" and size=${actualSize}.`,
        502,
        'GITHUB_ASSET_VERIFICATION_FAILED'
      );
    }

    verifiedAsset = uploaded;
  }

  return {
    githubReleaseId: release.id,
    githubAssetId: verifiedAsset.id,
    githubTagName: release.tag_name || tagName,
    githubAssetName: verifiedAsset.name,
    githubDownloadUrl: verifiedAsset.browser_download_url,
    verifiedSize: Number(verifiedAsset.size),
    reusedExistingAsset,
  };
}

async function readStreamIntoBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        chunks.push(value);
        total += value.byteLength;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return merged;
}

/**
 * Zero-copy Cloudflare Free-tier APK upload & verification pipeline:
 * 1. Enforces staging repository isolation (`assertStagingGitHubRepoSafe`).
 * 2. Creates/reuses a GitHub Draft Release (`draft: true`) for `v{versionName}-b{versionCode}`.
 * 3. Pipes browser `request.body` (`ReadableStream`) directly to `uploads.github.com`
 *    without buffering the 27.49 MB APK in Worker memory.
 * 4. Verifies GitHub's returned asset (`state === 'uploaded' && size === expectedFileSize`).
 * 5. Resolves the signed draft asset CDN URL and inspects `AndroidManifest.xml` via
 *    minimal HTTP `Range` requests (~65 KB total) using `parseApkFromRangeReader`.
 * 6. Enforces `packageName === 'com.riyajul.zoya'` and strict monotonic `versionCode`.
 * 7. Immediately deletes the uploaded draft asset on ANY verification failure.
 */
export async function streamAndVerifyGitHubDraftApk(
  input: GitHubStreamUploadInput,
  deps: GitHubReleasesServiceDeps
): Promise<GitHubStreamUploadResult> {
  assertStagingGitHubRepoSafe(deps.env);
  const adapter = getActiveGitHubReleasesAdapter(deps);

  if (
    !Number.isInteger(input.expectedFileSize) ||
    input.expectedFileSize < GITHUB_STREAM_MIN_APK_FILE_SIZE ||
    input.expectedFileSize > GITHUB_STREAM_MAX_APK_FILE_SIZE
  ) {
    throw new GitHubReleasesError(
      `APK file size must be between ${GITHUB_STREAM_MIN_APK_FILE_SIZE} bytes and ${GITHUB_STREAM_MAX_APK_FILE_SIZE} bytes.`,
      400,
      'INVALID_APK_SIZE'
    );
  }

  const versionNameHint = (input.versionNameHint || '').trim();
  const versionCodeHint = Number(input.versionCodeHint);
  if (!versionNameHint || !Number.isInteger(versionCodeHint) || versionCodeHint <= 0) {
    throw new GitHubReleasesError(
      'Valid x-version-name and positive integer x-version-code headers are required for GitHub streaming upload.',
      400,
      'INVALID_VERSION_HEADERS'
    );
  }

  const tagName = buildGitHubReleaseTagName(versionNameHint, versionCodeHint);
  const assetName = buildGitHubAssetFileName(versionNameHint);

  let release = await adapter.findReleaseByTag(tagName);
  if (release && release.draft === false) {
    throw new GitHubReleasesError(
      `GitHub release tag ${tagName} is already published. Increment versionCode before uploading a new APK.`,
      409,
      'GITHUB_TAG_ALREADY_PUBLISHED'
    );
  }

  if (!release) {
    const releaseBody = [
      `Official Zoya AI Assistant Android Release v${versionNameHint} (build ${versionCodeHint})`,
      `SHA-256: ${input.sha256}`,
      `Size: ${input.expectedFileSize} bytes`,
      input.releaseNotes ? `\n${input.releaseNotes}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    release = await adapter.createDraftRelease({
      tagName,
      name: `Zoya AI Assistant v${versionNameHint}`,
      body: releaseBody,
    });
  } else {
    // Clean up any stale or previous `.apk` draft asset before uploading fresh binary
    const existingAssets = Array.isArray(release.assets) ? release.assets : [];
    for (const asset of existingAssets) {
      if (
        asset &&
        typeof asset.id === 'number' &&
        (asset.name === assetName || asset.name.toLowerCase().endsWith('.apk'))
      ) {
        await adapter.deleteReleaseAsset(asset.id);
      }
    }
  }

  // Zero-copy pipe to uploads.github.com
  let uploaded: GitHubAssetRecord;
  if (typeof adapter.uploadReleaseAssetStream === 'function') {
    uploaded = await adapter.uploadReleaseAssetStream({
      releaseId: release.id,
      assetName,
      bodyStream: input.bodyStream,
      contentLength: input.expectedFileSize,
    });
  } else {
    const fallbackBytes = await readStreamIntoBytes(input.bodyStream);
    uploaded = await adapter.uploadReleaseAsset({
      releaseId: release.id,
      assetName,
      apkBytes: fallbackBytes,
    });
  }

  const actualSize = Number(uploaded?.size);
  const actualState = String(uploaded?.state || '');
  const downloadUrl = String(uploaded?.browser_download_url || '').trim();

  const cleanupUploadedAsset = async (): Promise<void> => {
    if (uploaded && typeof uploaded.id === 'number' && uploaded.id > 0) {
      try {
        await adapter.deleteReleaseAsset(uploaded.id);
      } catch {
        // Ignore best-effort cleanup error
      }
    }
  };

  if (
    !uploaded ||
    actualState !== 'uploaded' ||
    actualSize !== input.expectedFileSize ||
    !downloadUrl.startsWith('https://')
  ) {
    await cleanupUploadedAsset();
    const isTruncated =
      Number.isFinite(actualSize) && actualSize >= 0 && actualSize !== input.expectedFileSize;
    throw new GitHubReleasesError(
      `GitHub upload verification failed: expected state="uploaded" and exact size ${input.expectedFileSize} bytes, received state="${actualState}" and size=${actualSize}. Incomplete draft asset was automatically deleted.`,
      isTruncated ? 400 : 502,
      isTruncated ? 'GITHUB_UPLOAD_INCOMPLETE' : 'GITHUB_ASSET_VERIFICATION_FAILED'
    );
  }

  // Server-side AndroidManifest.xml verification via HTTP Range reads (~65 KB total)
  let totalBytesReadForInspection = 0;
  let apkMeta: ExtractedApkMetadata;

  try {
    const rangeUrl =
      typeof adapter.resolveDraftAssetRangeUrl === 'function'
        ? await adapter.resolveDraftAssetRangeUrl(uploaded.id)
        : downloadUrl;

    const readRange = async (offset: number, length: number): Promise<Uint8Array> => {
      let slice: Uint8Array;
      if (typeof adapter.readAssetByteRange === 'function') {
        slice = await adapter.readAssetByteRange(rangeUrl, offset, length);
      } else {
        if (!isAllowedGitHubAssetUrl(rangeUrl)) {
          throw new GitHubReleasesError(
            'Refused to perform HTTP Range read against a non-allowlisted asset host.',
            502,
            'GITHUB_RANGE_HOST_BLOCKED'
          );
        }
        const fetchFn = deps.fetchFn ?? ((...args) => fetch(...args));
        const endByte = Math.max(0, offset) + Math.max(1, length) - 1;
        const res = await fetchFn(rangeUrl, {
          method: 'GET',
          headers: {
            Range: `bytes=${Math.max(0, offset)}-${endByte}`,
            'User-Agent': 'Zoya-Release-Verifier/1.0',
          },
        });
        if (res.status !== 206 && res.status !== 200) {
          throw new GitHubReleasesError(
            `GitHub asset HTTP Range read failed (HTTP ${res.status}).`,
            502,
            'GITHUB_RANGE_READ_FAILED'
          );
        }
        const buf = new Uint8Array(await res.arrayBuffer());
        slice =
          res.status === 200
            ? buf.subarray(offset, Math.min(buf.byteLength, offset + length))
            : buf;
      }
      totalBytesReadForInspection += slice.byteLength;
      return slice;
    };

    apkMeta = await parseApkFromRangeReader(input.expectedFileSize, readRange);
  } catch (err) {
    await cleanupUploadedAsset();
    if (err instanceof GitHubReleasesError) {
      throw err;
    }
    throw new GitHubReleasesError(
      err instanceof Error
        ? `Invalid APK binary rejected during server-side manifest inspection: ${err.message}`
        : 'Invalid APK binary rejected during server-side manifest inspection.',
      400,
      'INVALID_APK_MANIFEST'
    );
  }

  if (apkMeta.packageName !== OFFICIAL_ZOYA_PACKAGE) {
    await cleanupUploadedAsset();
    throw new GitHubReleasesError(
      `Invalid APK packageName "${apkMeta.packageName}". Only official Zoya Assistant builds (${OFFICIAL_ZOYA_PACKAGE}) are accepted.`,
      400,
      'INVALID_PACKAGE_NAME'
    );
  }

  if (
    !apkMeta.versionName ||
    !Number.isInteger(apkMeta.versionCode) ||
    apkMeta.versionCode <= 0
  ) {
    await cleanupUploadedAsset();
    throw new GitHubReleasesError(
      'APK AndroidManifest.xml is missing a valid versionName or positive integer versionCode.',
      400,
      'INVALID_APK_MANIFEST'
    );
  }

  if (apkMeta.versionCode !== versionCodeHint) {
    await cleanupUploadedAsset();
    throw new GitHubReleasesError(
      `APK manifest versionCode (${apkMeta.versionCode}) does not match upload header x-version-code (${versionCodeHint}). Draft asset was automatically deleted.`,
      400,
      'VERSION_METADATA_MISMATCH'
    );
  }

  if (
    typeof input.latestPublishedVersionCode === 'number' &&
    input.latestPublishedVersionCode > 0 &&
    apkMeta.versionCode <= input.latestPublishedVersionCode
  ) {
    await cleanupUploadedAsset();
    const latestLabel = input.latestPublishedVersionName
      ? `${input.latestPublishedVersionName} (code ${input.latestPublishedVersionCode})`
      : `code ${input.latestPublishedVersionCode}`;
    throw new GitHubReleasesError(
      `Version downgrade/duplicate blocked: APK versionCode (${apkMeta.versionCode}) must be strictly greater than latest published release ${latestLabel}.`,
      409,
      'VERSION_CODE_NOT_MONOTONIC'
    );
  }

  return {
    apkMeta,
    githubReleaseId: release.id,
    githubAssetId: uploaded.id,
    githubTagName: release.tag_name || tagName,
    githubAssetName: uploaded.name || assetName,
    githubDownloadUrl: downloadUrl,
    verifiedSize: actualSize,
    totalBytesReadForInspection,
  };
}

/**
 * Lightweight pre-publish verification for GitHub-streamed drafts (1 JSON subrequest, 0 bytes downloaded).
 * Confirms the GitHub Draft Release and its uploaded APK asset still exist with exact size & state="uploaded".
 */
export async function verifyGitHubDraftReleaseAssetForPublish(
  params: {
    githubReleaseId: number;
    githubAssetId?: number | null;
    expectedFileSize: number;
    expectedAssetName?: string;
  },
  deps: GitHubReleasesServiceDeps
): Promise<GitHubDraftAssetVerificationResult> {
  const adapter = getActiveGitHubReleasesAdapter(deps);
  if (!Number.isInteger(params.githubReleaseId) || params.githubReleaseId <= 0) {
    return {
      valid: false,
      githubReleaseId: 0,
      githubAssetId: 0,
      githubTagName: '',
      githubDownloadUrl: '',
      verifiedSize: 0,
      reason: 'Draft release is missing a valid githubReleaseId.',
    };
  }

  const release = await adapter.findReleaseById(params.githubReleaseId);
  if (!release) {
    return {
      valid: false,
      githubReleaseId: params.githubReleaseId,
      githubAssetId: params.githubAssetId || 0,
      githubTagName: '',
      githubDownloadUrl: '',
      verifiedSize: 0,
      reason: `GitHub Draft Release #${params.githubReleaseId} no longer exists. Please re-upload the APK.`,
    };
  }

  const assets = Array.isArray(release.assets) ? release.assets : [];
  const matched =
    (params.githubAssetId
      ? assets.find((a) => a && a.id === params.githubAssetId)
      : undefined) ||
    (params.expectedAssetName
      ? assets.find((a) => a && a.name === params.expectedAssetName)
      : undefined) ||
    assets.find((a) => a && typeof a.name === 'string' && a.name.toLowerCase().endsWith('.apk'));

  if (!matched) {
    return {
      valid: false,
      githubReleaseId: release.id,
      githubAssetId: params.githubAssetId || 0,
      githubTagName: release.tag_name || '',
      githubDownloadUrl: '',
      verifiedSize: 0,
      reason: `No uploaded APK asset found on GitHub Draft Release #${release.id}.`,
    };
  }

  const actualSize = Number(matched.size);
  const downloadUrl = String(matched.browser_download_url || '').trim();
  if (
    matched.state !== 'uploaded' ||
    actualSize !== params.expectedFileSize ||
    !downloadUrl.startsWith('https://')
  ) {
    return {
      valid: false,
      githubReleaseId: release.id,
      githubAssetId: matched.id,
      githubTagName: release.tag_name || '',
      githubDownloadUrl: downloadUrl,
      verifiedSize: actualSize,
      reason: `GitHub draft asset verification failed: expected state="uploaded" and size=${params.expectedFileSize}, got state="${matched.state}" and size=${actualSize}.`,
    };
  }

  return {
    valid: true,
    githubReleaseId: release.id,
    githubAssetId: matched.id,
    githubTagName: release.tag_name || '',
    githubDownloadUrl: downloadUrl,
    verifiedSize: actualSize,
  };
}

export async function deleteGitHubReleaseForDraft(
  githubReleaseId: number,
  githubTagName: string | undefined,
  deps: GitHubReleasesServiceDeps
): Promise<void> {
  if (!Number.isInteger(githubReleaseId) || githubReleaseId <= 0) return;
  try {
    assertStagingGitHubRepoSafe(deps.env);
    const config = getGitHubReleasesConfig(deps.env);
    if (!deps.adapterOverride && !config.configured) return;
    const adapter = getActiveGitHubReleasesAdapter(deps);
    await adapter.deleteRelease(githubReleaseId, githubTagName);
  } catch (err) {
    const cfg = getGitHubReleasesConfig(deps.env);
    console.warn(
      'GitHub draft release cleanup notice:',
      redactGitHubSecrets(err instanceof Error ? err.message : String(err), cfg.token)
    );
  }
}

export async function finalizeGitHubReleasePublication(
  githubReleaseId: number,
  deps: GitHubReleasesServiceDeps
): Promise<GitHubReleaseRecord> {
  const adapter = getActiveGitHubReleasesAdapter(deps);
  const updated = await adapter.setReleaseDraftState(githubReleaseId, false);
  if (!updated || updated.draft !== false) {
    throw new GitHubReleasesError(
      'GitHub Release remained in draft state after publish request.',
      502,
      'GITHUB_PUBLISH_STATE_ERROR'
    );
  }
  return updated;
}

export async function revertGitHubReleaseToDraft(
  githubReleaseId: number,
  deps: GitHubReleasesServiceDeps
): Promise<void> {
  if (!Number.isInteger(githubReleaseId) || githubReleaseId <= 0) return;
  try {
    const adapter = getActiveGitHubReleasesAdapter(deps);
    await adapter.setReleaseDraftState(githubReleaseId, true);
  } catch (err) {
    const cfg = getGitHubReleasesConfig(deps.env);
    console.error(
      'GitHub reverse compensation (revert to draft) notice:',
      redactGitHubSecrets(err instanceof Error ? err.message : String(err), cfg.token)
    );
  }
}

export async function resolveGitHubAssetRedirectUrl(
  githubDownloadUrl: string,
  method: 'GET' | 'HEAD',
  deps: GitHubReleasesServiceDeps
): Promise<string> {
  const cleanUrl = (githubDownloadUrl || '').trim();
  if (!cleanUrl.startsWith('https://') || !isAllowedGitHubAssetUrl(cleanUrl)) {
    throw new GitHubReleasesError(
      'Invalid or non-allowlisted GitHub download URL.',
      500,
      'INVALID_GITHUB_DOWNLOAD_URL'
    );
  }

  if (deps.adapterOverride && typeof deps.adapterOverride.resolveDownloadRedirectUrl === 'function') {
    return deps.adapterOverride.resolveDownloadRedirectUrl(cleanUrl, method);
  }

  const fetchFn = deps.fetchFn ?? ((...args) => fetch(...args));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  try {
    const res = await fetchFn(cleanUrl, {
      method,
      redirect: 'manual',
      headers: {
        'User-Agent': 'Zoya-Download-Resolver/1.0',
      },
      signal: controller.signal,
    });
    const location = (res.headers.get('location') || '').trim();
    if (
      (res.status === 301 || res.status === 302 || res.status === 307 || res.status === 308) &&
      location &&
      isAllowedGitHubAssetUrl(location)
    ) {
      return location;
    }
  } catch {
    // Fall back to direct GitHub asset URL if pre-resolution times out
  } finally {
    clearTimeout(timer);
  }

  return cleanUrl;
}

export interface GitHubConnectionTestResult {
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
}

export async function verifyGitHubReleasesConnectionReadOnly(
  deps: GitHubReleasesServiceDeps
): Promise<GitHubConnectionTestResult> {
  const config = getGitHubReleasesConfig(deps.env);

  if (!config.configured) {
    return {
      status: 'FAIL',
      pass: false,
      configured: false,
      owner: config.owner,
      repo: config.repo,
      repoAccessible: false,
      visibility: null,
      contentsRead: false,
      contentsWrite: false,
      releasesEndpointAccessible: false,
      reason: 'GITHUB_RELEASES_TOKEN is not configured in server environment variables.',
    };
  }

  const fetchFn = deps.fetchFn ?? ((...args) => fetch(...args));
  const apiBase = `https://api.github.com/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}`;
  const headers = buildGitHubHeaders(config.token);

  try {
    const repoRes = await fetchFn(apiBase, {
      method: 'GET',
      headers,
    });
    const repoText = await repoRes.text();
    let repoJson: any = null;
    try {
      repoJson = repoText ? JSON.parse(repoText) : null;
    } catch {
      repoJson = null;
    }

    if (!repoRes.ok) {
      const apiMsg =
        repoJson && typeof repoJson.message === 'string'
          ? repoJson.message
          : `HTTP ${repoRes.status}`;
      return {
        status: 'FAIL',
        pass: false,
        configured: true,
        owner: config.owner,
        repo: config.repo,
        repoAccessible: false,
        visibility: null,
        contentsRead: false,
        contentsWrite: false,
        releasesEndpointAccessible: false,
        reason: redactGitHubSecrets(
          `GitHub repository check failed (HTTP ${repoRes.status}): ${apiMsg}`,
          config.token
        ),
      };
    }

    const fullName = String(repoJson?.full_name || '');
    const expectedFullName = `${config.owner}/${config.repo}`;
    const repoAccessible = fullName.toLowerCase() === expectedFullName.toLowerCase();
    const visibility =
      typeof repoJson?.visibility === 'string'
        ? repoJson.visibility
        : repoJson?.private === false
          ? 'public'
          : repoJson?.private === true
            ? 'private'
            : null;

    const perms = (repoJson && typeof repoJson.permissions === 'object' && repoJson.permissions) || {};
    const contentsRead = Boolean(
      perms.pull === true || perms.push === true || perms.admin === true || perms.maintain === true
    );
    const contentsWrite = Boolean(
      perms.push === true || perms.admin === true || perms.maintain === true
    );

    const releasesRes = await fetchFn(`${apiBase}/releases?per_page=1`, {
      method: 'GET',
      headers,
    });
    const releasesText = await releasesRes.text();
    let releasesJson: any = null;
    try {
      releasesJson = releasesText ? JSON.parse(releasesText) : null;
    } catch {
      releasesJson = null;
    }

    const releasesEndpointAccessible = Boolean(releasesRes.ok && Array.isArray(releasesJson));

    if (!repoAccessible) {
      return {
        status: 'FAIL',
        pass: false,
        configured: true,
        owner: config.owner,
        repo: config.repo,
        repoAccessible: false,
        visibility,
        contentsRead,
        contentsWrite,
        releasesEndpointAccessible,
        reason: `Repository mismatch: expected "${expectedFullName}", got "${fullName || 'unknown'}".`,
      };
    }

    if (!contentsRead || !contentsWrite) {
      return {
        status: 'FAIL',
        pass: false,
        configured: true,
        owner: config.owner,
        repo: config.repo,
        repoAccessible: true,
        visibility,
        contentsRead,
        contentsWrite,
        releasesEndpointAccessible,
        reason:
          'GitHub token authenticated, but lacks required Contents Read/Write (push) permission on repository.',
      };
    }

    if (!releasesEndpointAccessible) {
      return {
        status: 'FAIL',
        pass: false,
        configured: true,
        owner: config.owner,
        repo: config.repo,
        repoAccessible: true,
        visibility,
        contentsRead,
        contentsWrite,
        releasesEndpointAccessible: false,
        reason: `GitHub Releases endpoint check failed (HTTP ${releasesRes.status}).`,
      };
    }

    return {
      status: 'PASS',
      pass: true,
      configured: true,
      owner: config.owner,
      repo: config.repo,
      repoAccessible: true,
      visibility,
      contentsRead: true,
      contentsWrite: true,
      releasesEndpointAccessible: true,
      reason: `GitHub API access, repository ${expectedFullName}, and Contents Read/Write permissions verified.`,
    };
  } catch (err) {
    return {
      status: 'FAIL',
      pass: false,
      configured: true,
      owner: config.owner,
      repo: config.repo,
      repoAccessible: false,
      visibility: null,
      contentsRead: false,
      contentsWrite: false,
      releasesEndpointAccessible: false,
      reason: redactGitHubSecrets(
        err instanceof Error ? err.message : 'GitHub connection test failed.',
        config.token
      ),
    };
  }
}
