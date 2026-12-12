/**
 * Cloudflare Worker Firestore Adapter wrapping `FirestoreRestClient`.
 * Mirrors `ServerFirestoreAdapter` / `ServerFirestoreTransaction` contracts
 * so later phases can share business logic without `firebase-admin`.
 */

import {
  type FetchLike,
  type FirestoreEnvRecord,
  TARGET_FIREBASE_PROJECT_ID,
  resolveWorkerServiceAccountCredentials,
} from './auth';
import {
  type FirestoreDocumentRef,
  type FirestorePrecondition,
  type SleepLike,
  FirestoreRestClient,
} from './client';
import { decodeBytesBase64 } from './values';

export type CompatibleFirestoreBackendType = 'firestore-rest' | 'firebase-admin' | 'test-mock';

export interface WorkerDocSnapshot {
  exists: boolean;
  id: string;
  data: Record<string, any> | undefined;
}

export interface WorkerFirestoreTransaction {
  get(collectionName: string, docId: string): Promise<WorkerDocSnapshot>;
  batchGet?(refs: FirestoreDocumentRef[]): Promise<WorkerDocSnapshot[]>;
  set(
    collectionName: string,
    docId: string,
    data: Record<string, any>,
    options?: { merge?: boolean; precondition?: FirestorePrecondition }
  ): void;
  delete?(
    collectionName: string,
    docId: string,
    options?: { precondition?: FirestorePrecondition }
  ): void;
}

export interface WorkerFirestoreAdapter {
  readonly kind: 'firestore-rest';
  readonly configured: boolean;
  readonly backendType: CompatibleFirestoreBackendType;
  readonly projectId: string;
  readonly databaseId: string;
  readonly client: FirestoreRestClient;

  getCollectionDocs(
    collectionName: string
  ): Promise<Array<{ id: string; data: Record<string, any> }>>;
  countCollectionDocs(collectionName: string): Promise<number>;
  getDocumentById(collectionName: string, docId: string): Promise<WorkerDocSnapshot>;
  batchGetDocuments(refs: FirestoreDocumentRef[]): Promise<WorkerDocSnapshot[]>;
  queryDocumentsEq(
    collectionName: string,
    field: string,
    value: unknown,
    maxResults?: number
  ): Promise<Array<{ id: string; data: Record<string, any> }>>;
  setDocumentById(
    collectionName: string,
    docId: string,
    data: Record<string, any>,
    options?: { merge?: boolean; precondition?: FirestorePrecondition }
  ): Promise<void>;
  deleteDocumentById(
    collectionName: string,
    docId: string,
    options?: { precondition?: FirestorePrecondition }
  ): Promise<void>;
  runTransaction<T>(
    updateFunction: (transaction: WorkerFirestoreTransaction) => Promise<T>
  ): Promise<T>;
}

/**
 * Web-standard equivalent of `extractBinaryBuffer()` in `server/firebase.ts`.
 * Normalizes `Uint8Array`, `ArrayBuffer`, `ArrayBufferView`, `Buffer`, `{ toUint8Array() }`,
 * `{ toBuffer() }`, or base64 strings into a plain `Uint8Array`.
 */
export function extractWorkerBinaryBytes(rawField: unknown): Uint8Array | null {
  if (!rawField) return null;
  if (rawField instanceof Uint8Array) {
    return new Uint8Array(rawField.buffer, rawField.byteOffset, rawField.byteLength);
  }
  if (rawField instanceof ArrayBuffer) {
    return new Uint8Array(rawField);
  }
  if (ArrayBuffer.isView(rawField)) {
    return new Uint8Array(rawField.buffer, rawField.byteOffset, rawField.byteLength);
  }
  if (typeof (rawField as { toUint8Array?: () => Uint8Array }).toUint8Array === 'function') {
    const uint8 = (rawField as { toUint8Array: () => Uint8Array }).toUint8Array();
    return new Uint8Array(uint8.buffer, uint8.byteOffset, uint8.byteLength);
  }
  if (typeof (rawField as { toBuffer?: () => Uint8Array }).toBuffer === 'function') {
    const buf = (rawField as { toBuffer: () => Uint8Array }).toBuffer();
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  if (typeof rawField === 'string') {
    try {
      return decodeBytesBase64(rawField);
    } catch {
      return null;
    }
  }
  return null;
}

export function createWorkerFirestoreAdapterFromEnv(
  env: Partial<FirestoreEnvRecord>,
  options?: {
    fetchFn?: FetchLike;
    sleepFn?: SleepLike;
    nowMsFn?: () => number;
    randomFn?: () => number;
    maxTransactionRetries?: number;
    maxTransientRetries?: number;
    baseRetryDelayMs?: number;
    requestTimeoutMs?: number;
    useIsolateTokenCache?: boolean;
  }
): WorkerFirestoreAdapter | null {
  const creds = resolveWorkerServiceAccountCredentials(env, TARGET_FIREBASE_PROJECT_ID);
  if (!creds) {
    return null;
  }

  const client = new FirestoreRestClient(creds, options);

  return {
    kind: 'firestore-rest',
    configured: true,
    backendType: 'firestore-rest',
    projectId: creds.projectId,
    databaseId: creds.databaseId,
    client,

    async getCollectionDocs(collectionName: string) {
      const docs = await client.listDocuments(collectionName);
      return docs.map((d) => ({
        id: d.id,
        data: d.data,
      }));
    },

    async countCollectionDocs(collectionName: string) {
      return client.countDocuments(collectionName);
    },

    async getDocumentById(collectionName: string, docId: string) {
      const snap = await client.getDocument(collectionName, docId);
      return {
        exists: snap.exists,
        id: snap.id,
        data: snap.data,
      };
    },

    async batchGetDocuments(refs: FirestoreDocumentRef[]) {
      const snaps = await client.batchGet(refs);
      return snaps.map((snap) => ({
        exists: snap.exists,
        id: snap.id,
        data: snap.data,
      }));
    },

    async queryDocumentsEq(
      collectionName: string,
      field: string,
      value: unknown,
      maxResults = 1
    ) {
      const docs = await client.runQuery(collectionName, {
        filters: [{ field, op: 'EQUAL', value }],
        limit: maxResults,
      });
      return docs.map((d) => ({
        id: d.id,
        data: d.data,
      }));
    },

    async setDocumentById(
      collectionName: string,
      docId: string,
      data: Record<string, any>,
      writeOptions?: { merge?: boolean; precondition?: FirestorePrecondition }
    ) {
      await client.commit([
        {
          type: 'set',
          collectionName,
          docId,
          data,
          merge: writeOptions?.merge,
          precondition: writeOptions?.precondition,
        },
      ]);
    },

    async deleteDocumentById(
      collectionName: string,
      docId: string,
      deleteOptions?: { precondition?: FirestorePrecondition }
    ) {
      await client.commit([
        {
          type: 'delete',
          collectionName,
          docId,
          precondition: deleteOptions?.precondition,
        },
      ]);
    },

    async runTransaction<T>(
      updateFunction: (transaction: WorkerFirestoreTransaction) => Promise<T>
    ): Promise<T> {
      return client.runTransaction(async (tx) => {
        const wrapper: WorkerFirestoreTransaction = {
          async get(collectionName: string, docId: string) {
            const snap = await tx.get(collectionName, docId);
            return {
              exists: snap.exists,
              id: snap.id,
              data: snap.data,
            };
          },
          async batchGet(refs: FirestoreDocumentRef[]) {
            const snaps = await tx.batchGet(refs);
            return snaps.map((snap) => ({
              exists: snap.exists,
              id: snap.id,
              data: snap.data,
            }));
          },
          set(
            collectionName: string,
            docId: string,
            data: Record<string, any>,
            writeOptions?: { merge?: boolean; precondition?: FirestorePrecondition }
          ) {
            tx.set(collectionName, docId, data, writeOptions);
          },
          delete(
            collectionName: string,
            docId: string,
            deleteOptions?: { precondition?: FirestorePrecondition }
          ) {
            tx.delete(collectionName, docId, deleteOptions);
          },
        };
        return updateFunction(wrapper);
      });
    },
  };
}
