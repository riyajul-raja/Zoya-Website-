/**
 * Cloudflare Workers-compatible Firestore REST API v1 client.
 * Supports get, batchGet, listDocuments, runQuery, runAggregationQuery (count),
 * beginTransaction, commit (with deep-merge updateMask & preconditions), rollback,
 * transient retries, and safe transaction retries on ABORTED conflicts.
 */

import {
  type FetchLike,
  type FirestoreServiceAccountCredentials,
  GoogleOAuthTokenProvider,
  getSharedGoogleOAuthTokenProvider,
} from './auth';
import {
  type DecodeFirestoreOptions,
  type FirestoreRestValue,
  collectMergeMaskFieldPaths,
  decodeDocumentFields,
  decodeFirestoreValue,
  encodeDocumentFields,
  encodeFirestoreValue,
  escapeFieldPath,
} from './values';

const FIRESTORE_REST_ORIGIN = 'https://firestore.googleapis.com/v1';
const MAX_BATCH_GET_SIZE = 100;
const DEFAULT_MAX_TX_RETRIES = 5;
const DEFAULT_MAX_TRANSIENT_RETRIES = 1;
const DEFAULT_REQUEST_TIMEOUT_MS = 15000;

export interface FirestoreDocumentRef {
  collectionName: string;
  docId: string;
}

export interface FirestorePrecondition {
  exists?: boolean;
  updateTime?: string;
}

export interface FirestoreDocumentResult {
  exists: boolean;
  id: string;
  name: string;
  data: Record<string, any> | undefined;
  createTime?: string;
  updateTime?: string;
}

export interface FirestoreCollectionDocument {
  id: string;
  name: string;
  data: Record<string, any>;
  createTime?: string;
  updateTime?: string;
}

export type FirestoreWriteOp =
  | {
      type: 'set';
      collectionName: string;
      docId: string;
      data: Record<string, unknown>;
      merge?: boolean;
      precondition?: FirestorePrecondition;
    }
  | {
      type: 'delete';
      collectionName: string;
      docId: string;
      precondition?: FirestorePrecondition;
    };

export type FirestoreFieldFilterOp =
  | 'EQUAL'
  | 'NOT_EQUAL'
  | 'LESS_THAN'
  | 'LESS_THAN_OR_EQUAL'
  | 'GREATER_THAN'
  | 'GREATER_THAN_OR_EQUAL'
  | 'ARRAY_CONTAINS'
  | 'IN'
  | 'ARRAY_CONTAINS_ANY'
  | 'NOT_IN';

export interface FirestoreQueryFilter {
  field: string;
  op: FirestoreFieldFilterOp;
  value: unknown;
}

export interface FirestoreQueryOptions {
  filters?: FirestoreQueryFilter[];
  orderBy?: Array<{ field: string; direction?: 'ASCENDING' | 'DESCENDING' }>;
  limit?: number;
  transaction?: string;
  maskFieldPaths?: string[];
}

export interface FirestoreListOptions {
  pageSize?: number;
  maxPages?: number;
  maskFieldPaths?: string[];
  transaction?: string;
}

export interface FirestoreTransactionContext {
  readonly transactionId: string;
  get(collectionName: string, docId: string): Promise<FirestoreDocumentResult>;
  batchGet(refs: FirestoreDocumentRef[]): Promise<FirestoreDocumentResult[]>;
  set(
    collectionName: string,
    docId: string,
    data: Record<string, unknown>,
    options?: { merge?: boolean; precondition?: FirestorePrecondition }
  ): void;
  delete(
    collectionName: string,
    docId: string,
    options?: { precondition?: FirestorePrecondition }
  ): void;
}

const GRPC_STATUS_TO_SDK_CODE: Record<string, string> = {
  ABORTED: 'aborted',
  ALREADY_EXISTS: 'already-exists',
  CANCELLED: 'cancelled',
  DATA_LOSS: 'data-loss',
  DEADLINE_EXCEEDED: 'deadline-exceeded',
  FAILED_PRECONDITION: 'failed-precondition',
  INTERNAL: 'internal',
  INVALID_ARGUMENT: 'invalid-argument',
  NOT_FOUND: 'not-found',
  OK: 'ok',
  OUT_OF_RANGE: 'out-of-range',
  PERMISSION_DENIED: 'permission-denied',
  RESOURCE_EXHAUSTED: 'resource-exhausted',
  UNAUTHENTICATED: 'unauthenticated',
  UNAVAILABLE: 'unavailable',
  UNIMPLEMENTED: 'unimplemented',
  UNKNOWN: 'unknown',
};

export class FirestoreRestError extends Error {
  public readonly status: number;
  public readonly firestoreStatus: string;
  public readonly code: string;
  public readonly retryable: boolean;

  constructor(
    message: string,
    options: {
      status: number;
      firestoreStatus?: string;
      code?: string;
      retryable?: boolean;
    }
  ) {
    super(message);
    this.name = 'FirestoreRestError';
    this.status = options.status;
    this.firestoreStatus = (options.firestoreStatus || '').toUpperCase() || `HTTP_${options.status}`;
    this.code =
      options.code ||
      GRPC_STATUS_TO_SDK_CODE[this.firestoreStatus] ||
      (options.status === 409
        ? 'aborted'
        : options.status === 429
          ? 'resource-exhausted'
          : options.status === 503
            ? 'unavailable'
            : 'unknown');
    this.retryable = Boolean(options.retryable);
  }
}

export type SleepLike = (ms: number) => Promise<void>;

export interface FirestoreRestClientOptions {
  fetchFn?: FetchLike;
  sleepFn?: SleepLike;
  nowMsFn?: () => number;
  randomFn?: () => number;
  decodeOptions?: DecodeFirestoreOptions;
  maxTransactionRetries?: number;
  maxTransientRetries?: number;
  baseRetryDelayMs?: number;
  requestTimeoutMs?: number;
  useIsolateTokenCache?: boolean;
}

interface RawFirestoreDocument {
  name: string;
  fields?: Record<string, FirestoreRestValue>;
  createTime?: string;
  updateTime?: string;
}

function encodePathSegment(segment: string): string {
  return encodeURIComponent(segment);
}

function normalizeCollectionSegments(collectionName: string): string[] {
  return collectionName.split('/').filter((s) => s.length > 0);
}

function normalizeCollectionPath(collectionName: string): string {
  return normalizeCollectionSegments(collectionName).map(encodePathSegment).join('/');
}

function decodeResourceNameOnce(resourceName: string): string {
  if (!resourceName) return resourceName;
  return resourceName
    .split('/')
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    })
    .join('/');
}

function extractDocIdFromName(resourceName: string, fallback = ''): string {
  if (!resourceName) return fallback;
  const idx = resourceName.lastIndexOf('/');
  // Firestore REST API JSON responses always return unencoded UTF-8 resource names.
  // Do NOT run decodeURIComponent here, or literal percent IDs like "%40literal" get corrupted to "@literal".
  return idx >= 0 ? resourceName.slice(idx + 1) : resourceName;
}

function isAbortedConflictError(err: unknown): boolean {
  if (err instanceof FirestoreRestError) {
    return (
      err.code === 'aborted' ||
      err.firestoreStatus === 'ABORTED' ||
      (err.status === 409 && err.code !== 'already-exists')
    );
  }
  return false;
}

function isTransientNetworkOrServiceError(err: unknown): boolean {
  if (err instanceof FirestoreRestError) {
    return (
      err.code === 'unavailable' ||
      err.code === 'deadline-exceeded' ||
      err.firestoreStatus === 'UNAVAILABLE' ||
      err.firestoreStatus === 'DEADLINE_EXCEEDED' ||
      err.status === 503 ||
      err.status === 504
    );
  }
  // Network fetch failure (e.g. TypeError in Workers/Node) or timeout
  return err instanceof TypeError || (err instanceof Error && err.name === 'TimeoutError');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  if (value instanceof Date || value instanceof Uint8Array || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function deepMergePlainRecords(
  base: Record<string, unknown>,
  patch: Record<string, unknown>
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...base };
  for (const [key, patchVal] of Object.entries(patch)) {
    if (patchVal === undefined) continue;
    const baseVal = result[key];
    if (isPlainRecord(baseVal) && isPlainRecord(patchVal) && Object.keys(patchVal).length > 0) {
      result[key] = deepMergePlainRecords(baseVal, patchVal);
    } else {
      result[key] = patchVal;
    }
  }
  return result;
}

function coalesceTransactionWrite(
  prev: FirestoreWriteOp | undefined,
  next: FirestoreWriteOp
): FirestoreWriteOp {
  if (!prev) {
    return next;
  }

  const combinedPrecondition = next.precondition ?? prev.precondition;

  if (next.type === 'delete') {
    return {
      type: 'delete',
      collectionName: next.collectionName,
      docId: next.docId,
      precondition: combinedPrecondition,
    };
  }

  // `next` is a 'set'
  if (prev.type === 'delete') {
    // Doc was deleted earlier in this transaction; any subsequent set (even merge: true) defines the entire new document.
    return {
      type: 'set',
      collectionName: next.collectionName,
      docId: next.docId,
      data: next.data,
      merge: false,
      precondition: combinedPrecondition,
    };
  }

  if (!next.merge) {
    // Full overwrite replaces prior writes on the same doc
    return {
      type: 'set',
      collectionName: next.collectionName,
      docId: next.docId,
      data: next.data,
      merge: false,
      precondition: combinedPrecondition,
    };
  }

  // `next.merge === true` after a prior `set`
  return {
    type: 'set',
    collectionName: next.collectionName,
    docId: next.docId,
    data: deepMergePlainRecords(prev.data, next.data),
    merge: Boolean(prev.merge),
    precondition: combinedPrecondition,
  };
}

export class FirestoreRestClient {
  public readonly projectId: string;
  public readonly databaseId: string;
  public readonly documentsRoot: string;
  public readonly rawDocumentsRoot: string;

  private readonly tokenProvider: GoogleOAuthTokenProvider;
  private readonly fetchFn: FetchLike;
  private readonly sleepFn: SleepLike;
  private readonly randomFn: () => number;
  private readonly decodeOptions?: DecodeFirestoreOptions;
  private readonly maxTransactionRetries: number;
  private readonly maxTransientRetries: number;
  private readonly baseRetryDelayMs: number;
  private readonly requestTimeoutMs: number;

  constructor(
    creds: FirestoreServiceAccountCredentials,
    options?: FirestoreRestClientOptions
  ) {
    this.projectId = creds.projectId;
    this.databaseId = creds.databaseId;
    this.documentsRoot = `projects/${encodePathSegment(creds.projectId)}/databases/${encodePathSegment(creds.databaseId)}/documents`;
    this.rawDocumentsRoot = `projects/${creds.projectId}/databases/${creds.databaseId}/documents`;

    this.fetchFn = options?.fetchFn ?? ((...args) => fetch(...args));
    this.sleepFn =
      options?.sleepFn ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.randomFn = options?.randomFn ?? (() => Math.random());
    this.decodeOptions = options?.decodeOptions;
    this.maxTransactionRetries = options?.maxTransactionRetries ?? DEFAULT_MAX_TX_RETRIES;
    this.maxTransientRetries = options?.maxTransientRetries ?? DEFAULT_MAX_TRANSIENT_RETRIES;
    this.baseRetryDelayMs = options?.baseRetryDelayMs ?? 35;
    this.requestTimeoutMs = options?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

    const shouldUseIsolateCache =
      options?.useIsolateTokenCache ?? (!options?.fetchFn && !options?.nowMsFn);

    this.tokenProvider = shouldUseIsolateCache
      ? getSharedGoogleOAuthTokenProvider(creds)
      : new GoogleOAuthTokenProvider(creds, {
          fetchFn: this.fetchFn,
          nowMsFn: options?.nowMsFn,
          requestTimeoutMs: this.requestTimeoutMs,
        });
  }

  public getDocumentResourceName(collectionName: string, docId: string): string {
    const colPath = normalizeCollectionPath(collectionName);
    return `${this.documentsRoot}/${colPath}/${encodePathSegment(docId)}`;
  }

  public getRawDocumentResourceName(collectionName: string, docId: string): string {
    const colPath = normalizeCollectionSegments(collectionName).join('/');
    return `${this.rawDocumentsRoot}/${colPath}/${docId}`;
  }

  public getCollectionUrl(collectionName: string): string {
    const colPath = normalizeCollectionPath(collectionName);
    return `${FIRESTORE_REST_ORIGIN}/${this.documentsRoot}/${colPath}`;
  }

  public getDocumentUrl(collectionName: string, docId: string): string {
    return `${FIRESTORE_REST_ORIGIN}/${this.getDocumentResourceName(collectionName, docId)}`;
  }

  private computeJitteredDelayMs(attempt: number): number {
    const expDelay = this.baseRetryDelayMs * Math.pow(2, Math.max(0, attempt - 1));
    const jitterWindow = Math.max(1, Math.floor(expDelay * 0.5));
    const jitter = Math.floor(this.randomFn() * jitterWindow);
    return Math.min(expDelay + jitter, 5000);
  }

  private toDocumentResult(
    rawDoc: RawFirestoreDocument,
    fallbackId: string
  ): FirestoreDocumentResult {
    return {
      exists: true,
      id: extractDocIdFromName(rawDoc.name, fallbackId),
      name: rawDoc.name,
      data: decodeDocumentFields(rawDoc.fields, this.decodeOptions),
      createTime: rawDoc.createTime,
      updateTime: rawDoc.updateTime,
    };
  }

  private async requestJson<T>(
    url: string,
    init: { method: 'GET' | 'POST' | 'PATCH' | 'DELETE'; body?: unknown },
    options?: { allow404?: boolean; allowTransientRetry?: boolean }
  ): Promise<{ status: number; data: T | null }> {
    const transientAttempts =
      options?.allowTransientRetry === false ? 0 : Math.max(0, this.maxTransientRetries);

    for (let transientAttempt = 0; transientAttempt <= transientAttempts; transientAttempt++) {
      try {
        return await this.executeRequestOnce<T>(url, init, options);
      } catch (err) {
        if (
          transientAttempt < transientAttempts &&
          isTransientNetworkOrServiceError(err)
        ) {
          await this.sleepFn(this.computeJitteredDelayMs(transientAttempt + 1));
          continue;
        }
        throw err;
      }
    }

    throw new FirestoreRestError('Firestore request retry limit exhausted.', {
      status: 503,
      firestoreStatus: 'UNAVAILABLE',
      retryable: true,
    });
  }

  private async executeRequestOnce<T>(
    url: string,
    init: { method: 'GET' | 'POST' | 'PATCH' | 'DELETE'; body?: unknown },
    options?: { allow404?: boolean }
  ): Promise<{ status: number; data: T | null }> {
    for (let authAttempt = 0; authAttempt < 2; authAttempt++) {
      const accessToken = await this.tokenProvider.getAccessToken(false);
      const headers: Record<string, string> = {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      };
      let serializedBody: string | undefined;
      if (init.body !== undefined) {
        headers['Content-Type'] = 'application/json; charset=utf-8';
        serializedBody = JSON.stringify(init.body);
      }

      const timeoutSignal =
        typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(this.requestTimeoutMs)
          : undefined;

      const response = await this.fetchFn(url, {
        method: init.method,
        headers,
        body: serializedBody,
        ...(timeoutSignal ? { signal: timeoutSignal } : {}),
      });

      if (response.status === 404 && options?.allow404) {
        return { status: 404, data: null };
      }

      if (response.status === 401 && authAttempt === 0) {
        this.tokenProvider.invalidateCache(accessToken);
        continue;
      }

      const rawText = await response.text();
      let parsed: any = null;
      if (rawText) {
        try {
          parsed = JSON.parse(rawText);
        } catch {
          if (!response.ok) {
            throw new FirestoreRestError(
              `Firestore REST returned non-JSON error (HTTP ${response.status}).`,
              { status: response.status, retryable: response.status >= 500 }
            );
          }
          throw new FirestoreRestError(
            `Firestore REST returned invalid JSON payload (HTTP ${response.status}).`,
            { status: response.status }
          );
        }
      }

      if (!response.ok) {
        const errObj = Array.isArray(parsed) ? parsed[0]?.error : parsed?.error;
        const firestoreStatus =
          typeof errObj?.status === 'string' ? errObj.status.toUpperCase() : undefined;
        const message =
          (typeof errObj?.message === 'string' && errObj.message) ||
          `Firestore REST request failed (HTTP ${response.status}).`;
        const retryable =
          firestoreStatus === 'ABORTED' ||
          firestoreStatus === 'UNAVAILABLE' ||
          firestoreStatus === 'DEADLINE_EXCEEDED' ||
          response.status === 409 ||
          response.status === 503 ||
          response.status === 504;

        throw new FirestoreRestError(message, {
          status: response.status,
          firestoreStatus,
          retryable,
        });
      }

      return { status: response.status, data: parsed as T };
    }

    throw new FirestoreRestError('Firestore authentication retry exhausted.', {
      status: 401,
      firestoreStatus: 'UNAUTHENTICATED',
    });
  }

  /**
   * Reads a single document by collection and ID. Returns `exists: false` on HTTP 404.
   */
  public async getDocument(
    collectionName: string,
    docId: string,
    options?: { transaction?: string; maskFieldPaths?: string[] }
  ): Promise<FirestoreDocumentResult> {
    const url = new URL(this.getDocumentUrl(collectionName, docId));
    if (options?.transaction) {
      url.searchParams.set('transaction', options.transaction);
    }
    if (options?.maskFieldPaths && options.maskFieldPaths.length > 0) {
      for (const path of options.maskFieldPaths) {
        url.searchParams.append('mask.fieldPaths', escapeFieldPath(path));
      }
    }

    const res = await this.requestJson<RawFirestoreDocument>(
      url.toString(),
      { method: 'GET' },
      { allow404: true, allowTransientRetry: !options?.transaction }
    );

    if (res.status === 404 || !res.data) {
      return {
        exists: false,
        id: docId,
        name: this.getRawDocumentResourceName(collectionName, docId),
        data: undefined,
      };
    }

    return this.toDocumentResult(res.data, docId);
  }

  /**
   * Batch reads multiple documents using `:batchGet`, preserving the caller's exact input order
   * and normalizing percent-encoded vs unencoded UTF-8 resource paths consistently.
   */
  public async batchGet(
    refs: FirestoreDocumentRef[],
    options?: { transaction?: string; maskFieldPaths?: string[] }
  ): Promise<FirestoreDocumentResult[]> {
    if (refs.length === 0) {
      return [];
    }

    const exactResultsByName = new Map<string, FirestoreDocumentResult>();
    const decodedResultsByName = new Map<string, FirestoreDocumentResult>();

    const wireNames = refs.map((ref) =>
      this.getDocumentResourceName(ref.collectionName, ref.docId)
    );
    const rawNames = refs.map((ref) =>
      this.getRawDocumentResourceName(ref.collectionName, ref.docId)
    );
    const endpoint = `${FIRESTORE_REST_ORIGIN}/${this.documentsRoot}:batchGet`;

    for (let offset = 0; offset < rawNames.length; offset += MAX_BATCH_GET_SIZE) {
      // Firestore REST :batchGet JSON body MUST use unencoded UTF-8 document resource names
      const batchRawNames = rawNames.slice(offset, offset + MAX_BATCH_GET_SIZE);

      const body: Record<string, unknown> = {
        documents: batchRawNames,
      };
      if (options?.transaction) {
        body.transaction = options.transaction;
      }
      if (options?.maskFieldPaths && options.maskFieldPaths.length > 0) {
        body.mask = {
          fieldPaths: options.maskFieldPaths.map(escapeFieldPath),
        };
      }

      const res = await this.requestJson<
        Array<{ found?: RawFirestoreDocument; missing?: string; readTime?: string }>
      >(
        endpoint,
        { method: 'POST', body },
        { allowTransientRetry: !options?.transaction }
      );

      const entries = Array.isArray(res.data) ? res.data : [];
      for (const entry of entries) {
        if (entry?.found) {
          const docRes = this.toDocumentResult(
            entry.found,
            extractDocIdFromName(entry.found.name)
          );
          exactResultsByName.set(entry.found.name, docRes);
          decodedResultsByName.set(decodeResourceNameOnce(entry.found.name), docRes);
        } else if (typeof entry?.missing === 'string') {
          const id = extractDocIdFromName(entry.missing);
          const missingRes: FirestoreDocumentResult = {
            exists: false,
            id,
            name: entry.missing,
            data: undefined,
          };
          exactResultsByName.set(entry.missing, missingRes);
          decodedResultsByName.set(decodeResourceNameOnce(entry.missing), missingRes);
        }
      }
    }

    return refs.map((ref, idx) => {
      const rawName = rawNames[idx];
      const wireName = wireNames[idx];
      const matched =
        exactResultsByName.get(rawName) ||
        exactResultsByName.get(wireName) ||
        decodedResultsByName.get(rawName) ||
        decodedResultsByName.get(wireName);

      if (matched) {
        return {
          ...matched,
          id: ref.docId,
        };
      }

      return {
        exists: false,
        id: ref.docId,
        name: rawName,
        data: undefined,
      };
    });
  }

  /**
   * Lists all documents in a collection, following `nextPageToken` pagination and
   * throwing explicitly if `maxPages` is reached while more pages still exist.
   */
  public async listDocuments(
    collectionName: string,
    options?: FirestoreListOptions
  ): Promise<FirestoreCollectionDocument[]> {
    const requestedPageSize = options?.pageSize ?? 300;
    if (!Number.isInteger(requestedPageSize) || requestedPageSize <= 0) {
      throw new FirestoreRestError('listDocuments pageSize must be a positive integer.', {
        status: 400,
        firestoreStatus: 'INVALID_ARGUMENT',
      });
    }
    const maxPages = options?.maxPages ?? 100;
    if (!Number.isInteger(maxPages) || maxPages <= 0) {
      throw new FirestoreRestError('listDocuments maxPages must be a positive integer.', {
        status: 400,
        firestoreStatus: 'INVALID_ARGUMENT',
      });
    }

    const pageSize = Math.min(requestedPageSize, 1000);
    const baseUrl = this.getCollectionUrl(collectionName);
    const allDocs: FirestoreCollectionDocument[] = [];
    let pageToken: string | undefined;

    for (let page = 0; page < maxPages; page++) {
      const url = new URL(baseUrl);
      url.searchParams.set('pageSize', String(pageSize));
      if (pageToken) {
        url.searchParams.set('pageToken', pageToken);
      }
      if (options?.transaction) {
        url.searchParams.set('transaction', options.transaction);
      }
      if (options?.maskFieldPaths && options.maskFieldPaths.length > 0) {
        for (const path of options.maskFieldPaths) {
          url.searchParams.append('mask.fieldPaths', escapeFieldPath(path));
        }
      }

      const res = await this.requestJson<{
        documents?: RawFirestoreDocument[];
        nextPageToken?: string;
      }>(
        url.toString(),
        { method: 'GET' },
        { allowTransientRetry: !options?.transaction }
      );

      const docs = Array.isArray(res.data?.documents) ? res.data.documents : [];
      for (const rawDoc of docs) {
        allDocs.push({
          id: extractDocIdFromName(rawDoc.name),
          name: rawDoc.name,
          data: decodeDocumentFields(rawDoc.fields, this.decodeOptions),
          createTime: rawDoc.createTime,
          updateTime: rawDoc.updateTime,
        });
      }

      const nextToken = res.data?.nextPageToken;
      if (!nextToken) {
        return allDocs;
      }
      pageToken = nextToken;
    }

    throw new FirestoreRestError(
      `listDocuments exceeded maxPages (${maxPages}); results truncated at ${allDocs.length} documents.`,
      {
        status: 500,
        firestoreStatus: 'OUT_OF_RANGE',
      }
    );
  }

  /**
   * Executes a `structuredQuery` via `:runQuery`.
   * Rejects non-positive or non-integer `limit` values consistently with Firebase Admin SDK.
   */
  public async runQuery(
    collectionName: string,
    options?: FirestoreQueryOptions
  ): Promise<FirestoreCollectionDocument[]> {
    if (options?.limit !== undefined) {
      if (!Number.isInteger(options.limit) || options.limit <= 0) {
        throw new FirestoreRestError(
          `Query limit must be a positive integer (received ${String(options.limit)}).`,
          {
            status: 400,
            firestoreStatus: 'INVALID_ARGUMENT',
          }
        );
      }
    }

    const parts = normalizeCollectionSegments(collectionName);
    const collectionId = parts[parts.length - 1] || collectionName;
    const parentPrefix =
      parts.length > 1
        ? `${this.documentsRoot}/${parts.slice(0, -1).map(encodePathSegment).join('/')}`
        : this.documentsRoot;

    const structuredQuery: Record<string, unknown> = {
      from: [{ collectionId }],
    };

    if (options?.maskFieldPaths && options.maskFieldPaths.length > 0) {
      structuredQuery.select = {
        fields: options.maskFieldPaths.map((fp) => ({ fieldPath: escapeFieldPath(fp) })),
      };
    }

    if (options?.filters && options.filters.length > 0) {
      const fieldFilters = options.filters.map((f) => ({
        fieldFilter: {
          field: { fieldPath: escapeFieldPath(f.field) },
          op: f.op,
          value: encodeFirestoreValue(f.value),
        },
      }));

      structuredQuery.where =
        fieldFilters.length === 1
          ? fieldFilters[0]
          : {
              compositeFilter: {
                op: 'AND',
                filters: fieldFilters,
              },
            };
    }

    if (options?.orderBy && options.orderBy.length > 0) {
      structuredQuery.orderBy = options.orderBy.map((o) => ({
        field: { fieldPath: escapeFieldPath(o.field) },
        direction: o.direction || 'ASCENDING',
      }));
    }

    if (options?.limit !== undefined) {
      structuredQuery.limit = options.limit;
    }

    const body: Record<string, unknown> = {
      structuredQuery,
    };
    if (options?.transaction) {
      body.transaction = options.transaction;
    }

    const endpoint = `${FIRESTORE_REST_ORIGIN}/${parentPrefix}:runQuery`;
    const res = await this.requestJson<
      Array<{ document?: RawFirestoreDocument; readTime?: string; skippedResults?: number }>
    >(
      endpoint,
      { method: 'POST', body },
      { allowTransientRetry: !options?.transaction }
    );

    const rows = Array.isArray(res.data) ? res.data : [];
    const results: FirestoreCollectionDocument[] = [];
    for (const row of rows) {
      if (row && row.document) {
        results.push({
          id: extractDocIdFromName(row.document.name),
          name: row.document.name,
          data: decodeDocumentFields(row.document.fields, this.decodeOptions),
          createTime: row.document.createTime,
          updateTime: row.document.updateTime,
        });
      }
    }
    return results;
  }

  /**
   * Counts documents in a collection using `:runAggregationQuery` (COUNT aggregation).
   */
  public async countDocuments(collectionName: string): Promise<number> {
    const parts = normalizeCollectionSegments(collectionName);
    const collectionId = parts[parts.length - 1] || collectionName;
    const parentPrefix =
      parts.length > 1
        ? `${this.documentsRoot}/${parts.slice(0, -1).map(encodePathSegment).join('/')}`
        : this.documentsRoot;

    const endpoint = `${FIRESTORE_REST_ORIGIN}/${parentPrefix}:runAggregationQuery`;
    const res = await this.requestJson<
      Array<{
        result?: {
          aggregateFields?: Record<string, FirestoreRestValue>;
        };
      }>
    >(endpoint, {
      method: 'POST',
      body: {
        structuredAggregationQuery: {
          structuredQuery: {
            from: [{ collectionId }],
          },
          aggregations: [
            {
              alias: 'total_count',
              count: {},
            },
          ],
        },
      },
    });

    const firstRow = Array.isArray(res.data) ? res.data[0] : undefined;
    const countVal = firstRow?.result?.aggregateFields?.total_count;
    if (countVal && 'integerValue' in countVal) {
      const decoded = decodeFirestoreValue(countVal, this.decodeOptions);
      return Number(decoded) || 0;
    }
    return 0;
  }

  private serializeWriteOp(op: FirestoreWriteOp): Record<string, unknown> {
    // Firestore REST :commit JSON body MUST use unencoded UTF-8 document resource names
    const docName = this.getRawDocumentResourceName(op.collectionName, op.docId);
    const write: Record<string, unknown> = {};

    if (op.type === 'delete') {
      write.delete = docName;
    } else {
      const fields = encodeDocumentFields(op.data);
      write.update = {
        name: docName,
        fields,
      };
      if (op.merge) {
        write.updateMask = {
          fieldPaths: collectMergeMaskFieldPaths(fields),
        };
      }
    }

    if (op.precondition) {
      const currentDocument: Record<string, unknown> = {};
      if (typeof op.precondition.exists === 'boolean') {
        currentDocument.exists = op.precondition.exists;
      }
      if (typeof op.precondition.updateTime === 'string' && op.precondition.updateTime) {
        currentDocument.updateTime = op.precondition.updateTime;
      }
      if (Object.keys(currentDocument).length > 0) {
        write.currentDocument = currentDocument;
      }
    }

    return write;
  }

  /**
   * Executes one or more atomic writes via `:commit`.
   */
  public async commit(
    writes: FirestoreWriteOp[],
    options?: { transaction?: string }
  ): Promise<{ commitTime?: string; writeResults: Array<{ updateTime?: string }> }> {
    const endpoint = `${FIRESTORE_REST_ORIGIN}/${this.documentsRoot}:commit`;
    const body: Record<string, unknown> = {
      writes: writes.map((w) => this.serializeWriteOp(w)),
    };
    if (options?.transaction) {
      body.transaction = options.transaction;
    }

    const res = await this.requestJson<{
      commitTime?: string;
      writeResults?: Array<{ updateTime?: string }>;
    }>(
      endpoint,
      { method: 'POST', body },
      { allowTransientRetry: !options?.transaction }
    );

    return {
      commitTime: res.data?.commitTime,
      writeResults: Array.isArray(res.data?.writeResults) ? res.data.writeResults : [],
    };
  }

  public async beginTransaction(options?: {
    readOnly?: boolean;
    retryTransaction?: string;
  }): Promise<string> {
    const endpoint = `${FIRESTORE_REST_ORIGIN}/${this.documentsRoot}:beginTransaction`;
    const txOptions = options?.readOnly
      ? { readOnly: {} }
      : {
          readWrite: options?.retryTransaction
            ? { retryTransaction: options.retryTransaction }
            : {},
        };

    const res = await this.requestJson<{ transaction?: string }>(
      endpoint,
      {
        method: 'POST',
        body: { options: txOptions },
      },
      { allowTransientRetry: false }
    );

    if (!res.data?.transaction) {
      throw new FirestoreRestError('Firestore beginTransaction did not return a transaction ID.', {
        status: 500,
      });
    }

    return res.data.transaction;
  }

  public async rollbackTransaction(transactionId: string): Promise<void> {
    if (!transactionId) return;
    const endpoint = `${FIRESTORE_REST_ORIGIN}/${this.documentsRoot}:rollback`;
    await this.requestJson(
      endpoint,
      {
        method: 'POST',
        body: { transaction: transactionId },
      },
      { allowTransientRetry: false }
    );
  }

  /**
   * Executes a read-write Firestore transaction with:
   * - Unified retry for `ABORTED` (HTTP 409) and transient `503`/`DEADLINE_EXCEEDED` across `beginTransaction`, `tx.get`, `tx.batchGet`, and `commit`
   * - `retryTransaction` chaining on `ABORTED` conflicts
   * - Safe coalescing of repeated writes to the same document inside one transaction
   * - Jittered exponential backoff
   * - Read-before-write enforcement and rollback on non-retryable / user errors
   */
  public async runTransaction<T>(
    updateFunction: (tx: FirestoreTransactionContext) => Promise<T>,
    options?: { maxAttempts?: number }
  ): Promise<T> {
    const maxAttempts = Math.max(1, options?.maxAttempts ?? this.maxTransactionRetries);
    let previousAbortedTxId: string | undefined;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let transactionId: string | undefined;
      let commitStarted = false;

      try {
        transactionId = await this.beginTransaction({
          retryTransaction: previousAbortedTxId,
        });

        const activeTxId = transactionId;
        const pendingWritesByDoc = new Map<string, FirestoreWriteOp>();
        let hasQueuedWrite = false;

        const txContext: FirestoreTransactionContext = {
          transactionId: activeTxId,
          get: async (collectionName: string, docId: string) => {
            if (hasQueuedWrite) {
              throw new FirestoreRestError(
                'Firestore transactions require all reads to execute before writes.',
                { status: 400, firestoreStatus: 'INVALID_ARGUMENT' }
              );
            }
            return this.getDocument(collectionName, docId, { transaction: activeTxId });
          },
          batchGet: async (refs: FirestoreDocumentRef[]) => {
            if (hasQueuedWrite) {
              throw new FirestoreRestError(
                'Firestore transactions require all reads to execute before writes.',
                { status: 400, firestoreStatus: 'INVALID_ARGUMENT' }
              );
            }
            return this.batchGet(refs, { transaction: activeTxId });
          },
          set: (
            collectionName: string,
            docId: string,
            data: Record<string, unknown>,
            writeOptions?: { merge?: boolean; precondition?: FirestorePrecondition }
          ) => {
            hasQueuedWrite = true;
            const docKey = this.getRawDocumentResourceName(collectionName, docId);
            const nextOp: FirestoreWriteOp = {
              type: 'set',
              collectionName,
              docId,
              data,
              merge: writeOptions?.merge,
              precondition: writeOptions?.precondition,
            };
            pendingWritesByDoc.set(
              docKey,
              coalesceTransactionWrite(pendingWritesByDoc.get(docKey), nextOp)
            );
          },
          delete: (
            collectionName: string,
            docId: string,
            deleteOptions?: { precondition?: FirestorePrecondition }
          ) => {
            hasQueuedWrite = true;
            const docKey = this.getRawDocumentResourceName(collectionName, docId);
            const nextOp: FirestoreWriteOp = {
              type: 'delete',
              collectionName,
              docId,
              precondition: deleteOptions?.precondition,
            };
            pendingWritesByDoc.set(
              docKey,
              coalesceTransactionWrite(pendingWritesByDoc.get(docKey), nextOp)
            );
          },
        };

        const callbackResult = await updateFunction(txContext);
        commitStarted = true;
        await this.commit(Array.from(pendingWritesByDoc.values()), {
          transaction: activeTxId,
        });
        return callbackResult;
      } catch (err) {
        const isAborted = isAbortedConflictError(err);
        const isTransient = isTransientNetworkOrServiceError(err);
        const canRetry = (isAborted || isTransient) && attempt < maxAttempts;

        if (canRetry) {
          if (transactionId && !commitStarted && !isAborted) {
            await this.rollbackTransaction(transactionId).catch(() => {});
          }
          previousAbortedTxId = isAborted ? transactionId : undefined;
          await this.sleepFn(this.computeJitteredDelayMs(attempt));
          continue;
        }

        if (transactionId) {
          await this.rollbackTransaction(transactionId).catch(() => {});
        }
        throw err;
      }
    }

    throw new FirestoreRestError('Firestore transaction retry limit exhausted.', {
      status: 409,
      firestoreStatus: 'ABORTED',
      retryable: true,
    });
  }
}
