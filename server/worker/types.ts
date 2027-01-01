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
  LICENSE_KEY_ENCRYPTION_LEGACY_SECRET?: string;

  // Android free trial durable ledger device-ID HMAC-SHA256 secret (Worker secret binding)
  TRIAL_DEVICE_HMAC_SECRET?: string;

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

  // Cashfree Payment Gateway bindings ('sandbox' | 'production')
  CASHFREE_CLIENT_ID?: string;
  CASHFREE_SECRET_KEY?: string;
  CASHFREE_ENV?: string;
  CASHFREE_API_VERSION?: string;

  // Deployment environment safety controls
  ZOYA_ENVIRONMENT?: string;
  ALLOW_ISOLATED_SANDBOX_WORKER?: string;
  ALLOW_STAGING_RELEASE_PUBLISH?: string;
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
}

export type WorkerRouteHandler = (
  context: WorkerRequestContext
) => Promise<Response> | Response;
