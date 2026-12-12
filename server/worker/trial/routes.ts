/**
 * Cloudflare Worker HTTP handler for Android Trial Sync:
 * - POST    /api/trial/sync
 * - OPTIONS /api/trial/sync
 *
 * Uses zero Worker in-memory state and applies CORS headers to both success and error responses.
 */

import type { WorkerRequestContext } from '../types';
import {
  TrialSecretConfigurationError,
  TrialStorageUnavailableError,
  clampTrialDurationMs,
  syncDeviceTrialLedger,
  validateTrialDeviceId,
  verifyAndroidTrialClientAuthHeader,
} from './service';

const MAX_JSON_BODY_BYTES = 1024 * 1024; // 1MB safety cap matching other Worker API routes

function applyTrialCorsHeaders(headers: Headers): void {
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
  headers.set('Access-Control-Allow-Headers', 'Content-Type, Accept, X-Zoya-Client-Auth');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Cache-Control', 'no-store, no-cache, must-revalidate');
}

function writeJson(headers: Headers, status: number, body: unknown): Response {
  headers.set('Content-Type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(body), {
    status,
    headers,
  });
}

function writeError(headers: Headers, status: number, message: string, code: string): Response {
  return writeJson(headers, status, {
    success: false,
    code,
    error: message,
  });
}

async function parseJsonObjectBody(request: Request): Promise<Record<string, unknown>> {
  const rawText = await request.text();
  if (new TextEncoder().encode(rawText).byteLength > MAX_JSON_BODY_BYTES) {
    throw new Error('Request payload is too large.');
  }
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error('Invalid JSON body.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error('Invalid JSON body.');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid JSON body.');
  }
  return parsed as Record<string, unknown>;
}

export async function handleWorkerTrialRoutes(
  context: WorkerRequestContext
): Promise<Response | null> {
  const { request, env, pathname, method, services, nowMsFn } = context;

  if (pathname !== '/api/trial/sync') {
    return null;
  }

  const headers = new Headers();
  applyTrialCorsHeaders(headers);

  if (method === 'OPTIONS') {
    return new Response(null, { status: 204, headers });
  }

  if (method !== 'POST') {
    headers.set('Allow', 'POST, OPTIONS');
    return writeError(
      headers,
      405,
      `Method ${method} Not Allowed. Expected POST.`,
      'METHOD_NOT_ALLOWED'
    );
  }

  let body: Record<string, unknown>;
  try {
    body = await parseJsonObjectBody(request);
  } catch (err) {
    return writeError(
      headers,
      400,
      err instanceof Error ? err.message : 'Invalid JSON body.',
      'INVALID_JSON'
    );
  }

  const deviceValidation = validateTrialDeviceId(body.deviceId);
  if (!deviceValidation.valid || !deviceValidation.deviceId) {
    return writeError(
      headers,
      400,
      deviceValidation.error || 'Invalid deviceId.',
      'INVALID_DEVICE_ID'
    );
  }

  const suppliedClientAuth = request.headers.get('X-Zoya-Client-Auth');
  if (!verifyAndroidTrialClientAuthHeader(suppliedClientAuth, deviceValidation.deviceId)) {
    return writeError(
      headers,
      401,
      'Invalid or missing X-Zoya-Client-Auth header.',
      'INVALID_CLIENT_AUTH'
    );
  }

  const reportedUsed = clampTrialDurationMs(body.reportedUsedMs);
  const delta = clampTrialDurationMs(body.deltaMs);
  if (!reportedUsed.valid || !delta.valid) {
    return writeError(
      headers,
      400,
      'reportedUsedMs and deltaMs must be finite numbers.',
      'INVALID_TRIAL_USAGE'
    );
  }

  // Optional `body.action` ("sync" | "consume" | "check") is intentionally ignored per contract.

  try {
    const result = await syncDeviceTrialLedger(
      {
        deviceId: deviceValidation.deviceId,
        reportedUsedMs: reportedUsed.value,
        deltaMs: delta.value,
      },
      {
        firestore: services.firestore,
        env,
        nowMsFn,
      }
    );

    return writeJson(headers, 200, result);
  } catch (err) {
    if (err instanceof TrialSecretConfigurationError) {
      return writeError(headers, err.status, err.message, err.code);
    }
    if (err instanceof TrialStorageUnavailableError) {
      return writeError(headers, err.status, err.message, err.code);
    }
    return writeError(
      headers,
      503,
      'Durable trial storage is temporarily unavailable.',
      'STORAGE_UNAVAILABLE'
    );
  }
}
