/**
 * Cloudflare Worker environment bindings and service port definitions.
 * Prepared for Phase 1B (Firestore REST + WebCrypto) and Phase 1C (API route migration).
 */

import type { LicenseFcmTestSender } from './fcm/service';
import type { WorkerFirestoreAdapter } from './firestore/adapter';
import type { FetchLike } from './firestore/auth';
import type { GitHubReleasesAdapter } from './releases/githubReleases';

export interface FirestoreWorkerEnv {
  // Public site origin configuration (preserved; do not alter ENTITLEMENT_ISSUER)
  PUBLIC_SITE_URL?: string;
  APP_URL?: string;

  // Admin Portal auth secrets (injected via Wrangler secrets in later phases)
  ZOYA_ADMIN_PIN?: string;
  ADMIN_JWT_SECRET?: string;
  ADMIN_PASSWORD?: string;

  // Offline Android entitlement signing & reversible license encryption
  ENTITLEMENT_ES256_PRIVATE_KEY?: string;
  ENTITLEMENT_ES256_KEY_ID?: string;
  ENTITLEMENT_ES256_ADDITIONAL_PUBLIC_JWKS?: string;
  LICENSE_KEY_ENCRYPTION_SECRET?: string;

  // Firebase Firestore REST & FCM Service Account credentials
  FIREBASE_SERVICE_ACCOUNT_JSON?: string;
  FIREBASE_PROJECT_ID?: string;
  FIREBASE_CLIENT_EMAIL?: string;
  FIREBASE_PRIVATE_KEY?: string;
  FIRESTORE_DATABASE_ID?: string;
  FCM_RELEASE_TOPIC?: string;

  // Google OAuth PKCE & User Session signing
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GOOGLE_REDIRECT_URI?: string;
  SESSION_SECRET?: string;

  // GitHub Releases APK distribution
  GITHUB_RELEASES_TOKEN?: string;
  GITHUB_RELEASES_OWNER?: string;
  GITHUB_RELEASES_REPO?: string;

  // Deployment environment & staging safety controls
  ZOYA_ENVIRONMENT?: string;
  ALLOW_STAGING_RELEASE_PUBLISH?: string;

  // Cloudflare R2 Direct Multipart Upload & Presigned URL configuration
  R2_ACCOUNT_ID?: string;
  R2_BUCKET_NAME?: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
  R2_PUBLIC_BASE_URL?: string;
}

export interface WorkerR2UploadedPart {
  partNumber: number;
  etag: string;
}

export interface WorkerR2Range {
  offset?: number;
  length?: number;
  suffix?: number;
}

export interface WorkerR2HttpMetadata {
  contentType?: string;
  contentDisposition?: string;
  cacheControl?: string;
}

export interface WorkerR2Object {
  key: string;
  size: number;
  etag: string;
  httpEtag?: string;
  httpMetadata?: WorkerR2HttpMetadata;
  customMetadata?: Record<string, string>;
}

export interface WorkerR2ObjectBody extends WorkerR2Object {
  body: ReadableStream<Uint8Array>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface WorkerR2MultipartUpload {
  readonly key: string;
  readonly uploadId: string;
  uploadPart(
    partNumber: number,
    value: ReadableStream<Uint8Array> | ArrayBuffer | ArrayBufferView | string
  ): Promise<WorkerR2UploadedPart>;
  abort(): Promise<void>;
  complete(uploadedParts: WorkerR2UploadedPart[]): Promise<WorkerR2Object>;
}

export interface WorkerR2Bucket {
  head(key: string): Promise<WorkerR2Object | null>;
  get(key: string, options?: { range?: WorkerR2Range }): Promise<WorkerR2ObjectBody | null>;
  put(
    key: string,
    value: ReadableStream<Uint8Array> | ArrayBuffer | ArrayBufferView | string | null,
    options?: {
      httpMetadata?: WorkerR2HttpMetadata;
      customMetadata?: Record<string, string>;
    }
  ): Promise<WorkerR2Object | null>;
  delete(keys: string | string[]): Promise<void>;
  createMultipartUpload(
    key: string,
    options?: {
      httpMetadata?: WorkerR2HttpMetadata;
      customMetadata?: Record<string, string>;
    }
  ): Promise<WorkerR2MultipartUpload>;
  resumeMultipartUpload(key: string, uploadId: string): WorkerR2MultipartUpload;
}

export interface WorkerAssetsFetcher {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>;
}

export interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException?(): void;
}

export interface WorkerEnv extends FirestoreWorkerEnv {
  ASSETS?: WorkerAssetsFetcher;
  APK_BUCKET?: WorkerR2Bucket;
}

export interface WebCryptoServicePort {
  readonly kind: 'webcrypto';
  readonly available: boolean;
}

export interface WorkerServices {
  firestore: WorkerFirestoreAdapter | null;
  crypto: WebCryptoServicePort;
}

export interface WorkerRuntimeOverrides {
  fetchFn?: FetchLike;
  nowMsFn?: () => number;
  firestore?: WorkerFirestoreAdapter | null;
  githubAdapter?: GitHubReleasesAdapter | null;
  licenseFcmTestSender?: LicenseFcmTestSender | null;
  r2Bucket?: WorkerR2Bucket | null;
}

export interface WorkerRequestContext {
  request: Request;
  env: WorkerEnv;
  ctx: WorkerExecutionContext;
  url: URL;
  pathname: string;
  method: string;
  services: WorkerServices;
  fetchFn: FetchLike;
  /** Defined ONLY when tests explicitly inject a custom fetch function. Keeps production isolate token caches active. */
  customFetchFn?: FetchLike;
  nowMsFn: () => number;
  githubAdapter?: GitHubReleasesAdapter | null;
  licenseFcmTestSender?: LicenseFcmTestSender | null;
  r2Bucket?: WorkerR2Bucket | null;
}

export type WorkerRouteHandler = (
  context: WorkerRequestContext
) => Promise<Response> | Response;
