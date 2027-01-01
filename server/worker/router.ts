import { handleWorkerAdminRoutes } from './admin/routes';
import { handleWorkerAuthRoutes } from './auth/routes';
import { createWorkerFirestoreAdapterFromEnv } from './firestore/adapter';
import {
  PRODUCTION_ENVIRONMENT,
  SANDBOX_ENVIRONMENT,
  isIsolatedSandboxWorkerEnvironment,
  isNonProductionEnvironment,
} from './firestore/auth';
import { handleWorkerAccountRoutes, handleWorkerLicenseRoutes } from './licenses/routes';
import { getCashfreeConfig } from './payments/cashfreeClient';
import { handleWorkerPaymentRoutes } from './payments/routes';
import { handleWorkerReleaseRoutes } from './releases/routes';
import { errorResponse, jsonResponse } from './response';
import { handleWorkerTrialRoutes } from './trial/routes';
import type {
  WorkerEnv,
  WorkerExecutionContext,
  WorkerRequestContext,
  WorkerRuntimeOverrides,
  WorkerServices,
} from './types';

function createWorkerServices(
  env: WorkerEnv,
  overrides?: WorkerRuntimeOverrides
): WorkerServices {
  const webCryptoAvailable =
    typeof crypto !== 'undefined' && Boolean(crypto.subtle);

  const firestore =
    overrides && 'firestore' in overrides
      ? (overrides.firestore ?? null)
      : createWorkerFirestoreAdapterFromEnv(env, {
          fetchFn: overrides?.fetchFn,
          nowMsFn: overrides?.nowMsFn,
        });

  return {
    firestore,
    crypto: {
      kind: 'webcrypto',
      available: webCryptoAvailable,
    },
  };
}

function handleHealthCheck(context: WorkerRequestContext): Response {
  if (context.method !== 'GET' && context.method !== 'HEAD') {
    return errorResponse(
      405,
      `Method ${context.method} Not Allowed on /api/health.`,
      'METHOD_NOT_ALLOWED'
    );
  }

  const isIsolatedSandbox = isIsolatedSandboxWorkerEnvironment(context.env);
  const rawCashfreeEnv = String(context.env.CASHFREE_ENV || '').trim().toLowerCase();
  const cashfreeEnvironment =
    rawCashfreeEnv === 'sandbox' || rawCashfreeEnv === 'production'
      ? rawCashfreeEnv
      : 'unconfigured';
  let cashfreePayments = false;
  if (cashfreeEnvironment !== 'unconfigured') {
    try {
      getCashfreeConfig(context.env);
      cashfreePayments = true;
    } catch {
      cashfreePayments = false;
    }
  }

  const payload = {
    ok: true,
    success: true,
    service: 'zoyalive-worker',
    status: 'healthy',
    runtime: 'cloudflare-workers',
    environment: isIsolatedSandbox ? SANDBOX_ENVIRONMENT : PRODUCTION_ENVIRONMENT,
    phase: 'free-tier-github-stream',
    timestamp: new Date(context.nowMsFn()).toISOString(),
    capabilities: {
      staticAssets: Boolean(context.env.ASSETS),
      webCrypto: context.services.crypto.available,
      firestoreRest: Boolean(context.services.firestore?.configured),
      githubDirectStream: Boolean(
        context.githubAdapter || context.env.GITHUB_RELEASES_TOKEN?.trim()
      ),
      userAuthSession: true,
      accountDashboard: true,
      licensesApi: true,
      adminAuth: true,
      adminReleases: true,
      apkUpload: true,
      githubReleases: true,
      fcmNotifications: true,
      deviceRegistration: true,
      adminLicenses: true,
      trialSync: true,
      cashfreePayments,
      cashfreeEnvironment,
    },
  };

  if (context.method === 'HEAD') {
    const res = jsonResponse(payload, 200);
    return new Response(null, {
      status: res.status,
      headers: res.headers,
    });
  }

  return jsonResponse(payload, 200);
}

export async function handleWorkerApiRequest(
  request: Request,
  env: WorkerEnv,
  ctx: WorkerExecutionContext,
  overrides?: WorkerRuntimeOverrides
): Promise<Response> {
  if (isNonProductionEnvironment(env) && !isIsolatedSandboxWorkerEnvironment(env)) {
    return errorResponse(
      503,
      'This Worker is production-only and refuses to run in a non-production environment.',
      'NON_PRODUCTION_ENVIRONMENT_BLOCKED'
    );
  }

  const url = new URL(request.url);
  const rewrittenRoute = (url.searchParams.get('__route') || '').trim();
  const rawReqPath = (url.pathname.replace(/\/+$/, '') || '/');

  let rawPath: string;
  if (rewrittenRoute) {
    rawPath = rewrittenRoute;
  } else if (
    rawReqPath === '/api/admin/notify' ||
    rawReqPath === '/admin/notify' ||
    (url.searchParams.get('action') === 'notify' &&
      (rawReqPath === '/api/admin/releases' ||
        rawReqPath === '/admin/releases' ||
        rawReqPath === '/api/releases' ||
        rawReqPath === '/releases'))
  ) {
    rawPath = '/api/admin/notify';
  } else {
    rawPath = url.pathname;
  }

  const normalizedWithApi =
    rawPath === '/api' || rawPath.startsWith('/api/')
      ? rawPath
      : `/api${rawPath.startsWith('/') ? rawPath : `/${rawPath}`}`;
  const pathname = normalizedWithApi.replace(/\/+$/, '') || '/';
  const method = request.method.toUpperCase();

  const context: WorkerRequestContext = {
    request,
    env,
    ctx,
    url,
    pathname,
    method,
    services: createWorkerServices(env, overrides),
    fetchFn: overrides?.fetchFn ?? ((...args) => fetch(...args)),
    customFetchFn: overrides?.fetchFn,
    nowMsFn: overrides?.nowMsFn ?? (() => Date.now()),
    githubAdapter: overrides?.githubAdapter ?? null,
    licenseFcmTestSender: overrides?.licenseFcmTestSender ?? null,
  };

  if (pathname === '/api/health') {
    return handleHealthCheck(context);
  }

  const authResponse = await handleWorkerAuthRoutes(context);
  if (authResponse) {
    return authResponse;
  }

  const accountResponse = await handleWorkerAccountRoutes(context);
  if (accountResponse) {
    return accountResponse;
  }

  const licenseResponse = await handleWorkerLicenseRoutes(context);
  if (licenseResponse) {
    return licenseResponse;
  }

  const releaseResponse = await handleWorkerReleaseRoutes(context);
  if (releaseResponse) {
    return releaseResponse;
  }

  const trialResponse = await handleWorkerTrialRoutes(context);
  if (trialResponse) {
    return trialResponse;
  }

  const paymentResponse = await handleWorkerPaymentRoutes(context);
  if (paymentResponse) {
    return paymentResponse;
  }

  const adminResponse = await handleWorkerAdminRoutes(context);
  if (adminResponse) {
    return adminResponse;
  }

  return errorResponse(
    404,
    `Endpoint ${method} ${pathname} not found.`,
    'API_ROUTE_NOT_FOUND'
  );
}
