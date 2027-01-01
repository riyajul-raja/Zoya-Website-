import {
  isIsolatedSandboxWorkerEnvironment,
  isNonProductionEnvironment,
} from './firestore/auth';
import { errorResponse } from './response';
import { handleWorkerApiRequest } from './router';
import type { WorkerEnv, WorkerExecutionContext } from './types';

export default {
  async fetch(
    request: Request,
    env: WorkerEnv,
    ctx: WorkerExecutionContext
  ): Promise<Response> {
    if (isNonProductionEnvironment(env) && !isIsolatedSandboxWorkerEnvironment(env)) {
      return errorResponse(
        503,
        'This Worker is production-only and refuses to run in a non-production environment.',
        'NON_PRODUCTION_ENVIRONMENT_BLOCKED'
      );
    }

    const url = new URL(request.url);

    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      try {
        return await handleWorkerApiRequest(request, env, ctx);
      } catch (err: unknown) {
        console.error('Unhandled Cloudflare Worker API error:', err);
        return errorResponse(
          500,
          err instanceof Error ? err.message : 'Internal Server Error',
          'INTERNAL_SERVER_ERROR'
        );
      }
    }

    if (!env.ASSETS) {
      return errorResponse(
        500,
        'Static assets binding is not configured.',
        'ASSETS_NOT_CONFIGURED'
      );
    }

    return env.ASSETS.fetch(request);
  },
};
