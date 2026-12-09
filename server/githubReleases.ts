export const DEFAULT_GITHUB_RELEASES_OWNER = 'riyajul-raja';
export const DEFAULT_GITHUB_RELEASES_REPO = 'Zoya-Releases';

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
  apkBuffer: Buffer;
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
    apkBuffer: Buffer;
  }): Promise<GitHubAssetRecord>;
  setReleaseDraftState(releaseId: number, draft: boolean): Promise<GitHubReleaseRecord>;
  deleteRelease(releaseId: number, tagName?: string): Promise<void>;
  resolveDownloadRedirectUrl?(
    githubDownloadUrl: string,
    method: 'GET' | 'HEAD'
  ): Promise<string>;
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

let testAdapterOverride: GitHubReleasesAdapter | null = null;

export function setGitHubReleasesTestAdapter(adapter: GitHubReleasesAdapter | null): void {
  testAdapterOverride = adapter;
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
 * Sanitizes any error text to guarantee the GitHub Personal Access Token
 * is never leaked in logs or HTTP error responses.
 */
function redactSecrets(message: string, token?: string): string {
  let clean = String(message || 'Unknown GitHub Releases error');
  if (token && token.length >= 4) {
    clean = clean.split(token).join('[REDACTED_GITHUB_TOKEN]');
  }
  return clean.replace(/gh[pousr]_[A-Za-z0-9_]+/g, '[REDACTED_GITHUB_TOKEN]');
}

/**
 * Resolves GitHub Releases configuration strictly from server-side environment variables.
 * Never exposes `token` to client responses or logs.
 */
export function getGitHubReleasesConfig(): GitHubReleasesConfig {
  const token = stripSurroundingQuotes(String(process.env.GITHUB_RELEASES_TOKEN || ''));
  const owner =
    stripSurroundingQuotes(String(process.env.GITHUB_RELEASES_OWNER || '')) ||
    DEFAULT_GITHUB_RELEASES_OWNER;
  const repo =
    stripSurroundingQuotes(String(process.env.GITHUB_RELEASES_REPO || '')) ||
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

function createLiveGitHubReleasesAdapter(config: GitHubReleasesConfig): GitHubReleasesAdapter {
  const apiBase = `https://api.github.com/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}`;
  const uploadBase = `https://uploads.github.com/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}`;

  const parseGitHubJson = async (res: Response, context: string): Promise< any > => {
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
      const safeMsg = redactSecrets(`${context} failed (${res.status}): ${apiMsg}`, config.token);
      const status = res.status === 401 || res.status === 403 ? 502 : 502;
      const code =
        res.status === 401 || res.status === 403
          ? 'GITHUB_AUTH_FAILED'
          : 'GITHUB_API_ERROR';
      throw new GitHubReleasesError(safeMsg, status, code);
    }
    return parsed;
  };

  return {
    async findReleaseById(releaseId: number): Promise<GitHubReleaseRecord | null> {
      if (!Number.isInteger(releaseId) || releaseId <= 0) return null;
      const res = await fetch(`${apiBase}/releases/${releaseId}`, {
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
      // List releases (includes unpublished draft releases when authenticated with write token)
      const res = await fetch(`${apiBase}/releases?per_page=50`, {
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
      const res = await fetch(`${apiBase}/releases`, {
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
      const res = await fetch(`${apiBase}/releases/assets/${assetId}`, {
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
      apkBuffer: Buffer;
    }): Promise<GitHubAssetRecord> {
      const url = `${uploadBase}/releases/${params.releaseId}/assets?name=${encodeURIComponent(params.assetName)}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: buildGitHubHeaders(config.token, {
          'Content-Type': 'application/vnd.android.package-archive',
          'Content-Length': String(params.apkBuffer.length),
        }),
        body: new Uint8Array(
          params.apkBuffer.buffer,
          params.apkBuffer.byteOffset,
          params.apkBuffer.byteLength
        ) as unknown as BodyInit,
      });
      return (await parseGitHubJson(res, 'GitHub uploadReleaseAsset')) as GitHubAssetRecord;
    },

    async setReleaseDraftState(releaseId: number, draft: boolean): Promise<GitHubReleaseRecord> {
      const res = await fetch(`${apiBase}/releases/${releaseId}`, {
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
        const res = await fetch(`${apiBase}/releases/${releaseId}`, {
          method: 'DELETE',
          headers: buildGitHubHeaders(config.token),
        });
        if (!res.ok && res.status !== 404 && res.status !== 204) {
          await parseGitHubJson(res, 'GitHub deleteRelease');
        }
      }
      if (tagName) {
        try {
          await fetch(`${apiBase}/git/refs/tags/${encodeURIComponent(tagName)}`, {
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
        const res = await fetch(githubDownloadUrl, {
          method,
          redirect: 'manual',
          headers: {
            'User-Agent': 'Zoya-Download-Resolver/1.0',
          },
          signal: controller.signal,
        });
        const location = res.headers.get('location');
        if (
          (res.status === 301 || res.status === 302 || res.status === 307 || res.status === 308) &&
          location &&
          location.startsWith('https://')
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

export function getActiveGitHubReleasesAdapter(): GitHubReleasesAdapter {
  if (testAdapterOverride) {
    return testAdapterOverride;
  }

  const config = getGitHubReleasesConfig();
  if (!config.configured) {
    throw new GitHubReleasesError(
      'Cannot publish release: GitHub Releases storage credentials (GITHUB_RELEASES_TOKEN) are not configured on the server.',
      503,
      'GITHUB_STORAGE_NOT_CONFIGURED'
    );
  }

  return createLiveGitHubReleasesAdapter(config);
}

/**
 * Step 1 of Atomic GitHub Publish:
 * - Resolves or creates an unpublished (`draft: true`) GitHub Release using deterministic tag `v{versionName}-b{versionCode}`.
 * - Checks existing assets on that release:
 *   - If an asset with `state === 'uploaded'` and exact `size === expectedFileSize` already exists, reuses it (0 duplicate uploads on retry).
 *   - If an incomplete or size-mismatched asset exists, deletes it before uploading.
 * - Uploads the verified APK buffer and strictly verifies `asset.state === 'uploaded'` and `asset.size === expectedFileSize`.
 * - Leaves the GitHub Release in `draft: true` until Step 2 (`finalizeGitHubReleasePublication`) is called.
 */
export async function uploadAndVerifyGitHubDraftReleaseAsset(
  input: GitHubPublishUploadInput
): Promise<GitHubPublishUploadResult> {
  const adapter = getActiveGitHubReleasesAdapter();
  const tagName = buildGitHubReleaseTagName(input.versionName, input.versionCode);
  const assetName = buildGitHubAssetFileName(input.versionName);

  if (!input.apkBuffer || input.apkBuffer.length <= 0) {
    throw new GitHubReleasesError('Cannot upload empty APK buffer to GitHub Releases.', 400, 'INVALID_APK_BUFFER');
  }
  if (input.expectedFileSize > 0 && input.apkBuffer.length !== input.expectedFileSize) {
    throw new GitHubReleasesError(
      `APK buffer size (${input.apkBuffer.length} bytes) does not match expected release size (${input.expectedFileSize} bytes).`,
      400,
      'APK_SIZE_MISMATCH'
    );
  }

  // 1. Find existing release by saved ID or deterministic tag (idempotent retry support)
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
      `Size: ${input.apkBuffer.length} bytes`,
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

  // 2. Inspect existing assets on the release for idempotency & stale/partial asset cleanup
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
      Number(asset.size) === input.apkBuffer.length &&
      typeof asset.browser_download_url === 'string' &&
      asset.browser_download_url.startsWith('https://')
    ) {
      verifiedAsset = asset;
      reusedExistingAsset = true;
    } else {
      // Remove incomplete ("starter") or size-mismatched asset before re-uploading
      await adapter.deleteReleaseAsset(asset.id);
    }
  }

  // 3. Upload fresh APK binary if no verified asset was already present
  if (!verifiedAsset) {
    const uploaded = await adapter.uploadReleaseAsset({
      releaseId: release.id,
      assetName,
      apkBuffer: input.apkBuffer,
    });

    const actualSize = Number(uploaded?.size);
    const actualState = String(uploaded?.state || '');
    const downloadUrl = String(uploaded?.browser_download_url || '').trim();

    if (
      !uploaded ||
      actualState !== 'uploaded' ||
      actualSize !== input.apkBuffer.length ||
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
        `GitHub Releases asset verification failed: expected state="uploaded" and size=${input.apkBuffer.length}, got state="${actualState}" and size=${actualSize}.`,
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

/**
 * Step 2 of Atomic GitHub Publish:
 * Flips the verified GitHub Release from `draft: true` to `draft: false` (publicly downloadable).
 */
export async function finalizeGitHubReleasePublication(
  githubReleaseId: number
): Promise<GitHubReleaseRecord> {
  const adapter = getActiveGitHubReleasesAdapter();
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

/**
 * Reverse Compensation Hook:
 * If Firestore `isPublished: true` commit fails after GitHub Release was flipped to `draft: false`,
 * reverts the GitHub Release back to `draft: true` so an unpublished release is never left live.
 */
export async function revertGitHubReleaseToDraft(githubReleaseId: number): Promise<void> {
  if (!Number.isInteger(githubReleaseId) || githubReleaseId <= 0) return;
  try {
    const adapter = getActiveGitHubReleasesAdapter();
    await adapter.setReleaseDraftState(githubReleaseId, true);
  } catch (err) {
    const cfg = getGitHubReleasesConfig();
    console.error(
      'GitHub reverse compensation (revert to draft) notice:',
      redactSecrets(err instanceof Error ? err.message : String(err), cfg.token)
    );
  }
}

/**
 * Resolves the direct download redirect URL for a published GitHub Release asset.
 * Uses the adapter's pre-resolver (`objects.githubusercontent.com`) when available,
 * falling back to the canonical `githubDownloadUrl`.
 */
export async function resolveGitHubAssetRedirectUrl(
  githubDownloadUrl: string,
  method: 'GET' | 'HEAD' = 'GET'
): Promise<string> {
  const cleanUrl = (githubDownloadUrl || '').trim();
  if (!cleanUrl.startsWith('https://')) {
    throw new GitHubReleasesError('Invalid GitHub download URL.', 500, 'INVALID_GITHUB_DOWNLOAD_URL');
  }

  if (testAdapterOverride && typeof testAdapterOverride.resolveDownloadRedirectUrl === 'function') {
    return testAdapterOverride.resolveDownloadRedirectUrl(cleanUrl, method);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  try {
    const res = await fetch(cleanUrl, {
      method,
      redirect: 'manual',
      headers: {
        'User-Agent': 'Zoya-Download-Resolver/1.0',
      },
      signal: controller.signal,
    });
    const location = res.headers.get('location');
    if (
      (res.status === 301 || res.status === 302 || res.status === 307 || res.status === 308) &&
      location &&
      location.startsWith('https://')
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

/**
 * Strictly READ-ONLY connection and permission verifier for GitHub Releases storage.
 * - Verifies server-side GITHUB_RELEASES_TOKEN, GITHUB_RELEASES_OWNER, and GITHUB_RELEASES_REPO.
 * - Verifies repository access (riyajul-raja/Zoya-Releases) and Contents Read/Write permission via GET /repos/{owner}/{repo} and GET /repos/{owner}/{repo}/releases.
 * - Never creates releases, never uploads assets, never writes to Firestore, and never exposes token values.
 */
export async function verifyGitHubReleasesConnectionReadOnly(): Promise<GitHubConnectionTestResult> {
  const config = getGitHubReleasesConfig();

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

  const apiBase = `https://api.github.com/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}`;
  const headers = buildGitHubHeaders(config.token);

  try {
    // 1. Read-only GET /repos/{owner}/{repo} to verify authentication, repository identity, and token permissions
    const repoRes = await fetch(apiBase, {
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
        reason: redactSecrets(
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

    // 2. Read-only GET /repos/{owner}/{repo}/releases?per_page=1 to verify authenticated Releases API access
    const releasesRes = await fetch(`${apiBase}/releases?per_page=1`, {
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
      reason: redactSecrets(
        err instanceof Error ? err.message : 'GitHub connection test failed.',
        config.token
      ),
    };
  }
}

