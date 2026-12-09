// server/apiHandler.ts
import crypto7 from "crypto";
import path2 from "path";

// server/storage.ts
import crypto from "crypto";
import fs from "fs";
import path from "path";

// server/firebase.ts
import "dotenv/config";
import {
  initializeApp as initializeAdminApp,
  getApps as getAdminApps,
  cert
} from "firebase-admin/app";
import {
  getFirestore as getAdminFirestoreInstance
} from "firebase-admin/firestore";
var TARGET_FIREBASE_PROJECT_ID = "zoya-updates";
var TARGET_FIRESTORE_DATABASE_ID = "(default)";
var cachedAdminApp = null;
var cachedAdminDb = null;
var cachedAdminProjectId = null;
var cachedAdminDatabaseId = null;
var adminDbConfigured = false;
var testAdapterOverride = null;
function resetAdminFirestoreCache() {
  cachedAdminApp = null;
  cachedAdminDb = null;
  cachedAdminProjectId = null;
  cachedAdminDatabaseId = null;
  adminDbConfigured = false;
}
function stripSurroundingQuotes(val) {
  const trimmed = val.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') || trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}
function resolveCanonicalProjectId(candidate, defaultProjectId) {
  const cleaned = stripSurroundingQuotes(String(candidate || ""));
  if (!cleaned || cleaned === "distinguished-arena-4wr9b") {
    return defaultProjectId;
  }
  return cleaned;
}
function resolveCanonicalDatabaseId(candidate) {
  const cleaned = stripSurroundingQuotes(String(candidate || ""));
  if (!cleaned || cleaned === "(default)" || cleaned.startsWith("ai-studio-") || cleaned.includes("distinguished-arena")) {
    return TARGET_FIRESTORE_DATABASE_ID;
  }
  return cleaned;
}
function parseServiceAccountJsonString(rawInput) {
  const unquoted = stripSurroundingQuotes(rawInput);
  if (!unquoted) return null;
  const candidates = [];
  if (unquoted.startsWith("{")) {
    candidates.push(unquoted);
  } else {
    try {
      const decoded = Buffer.from(unquoted, "base64").toString("utf-8").trim();
      if (decoded.startsWith("{")) {
        candidates.push(decoded);
      }
    } catch {
    }
    candidates.push(unquoted);
  }
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch {
      try {
        const escapedNewlines = candidate.replace(/\r?\n/g, "\\n");
        return JSON.parse(escapedNewlines);
      } catch {
      }
    }
  }
  return null;
}
function getServerServiceAccountCredentials(defaultProjectId = TARGET_FIREBASE_PROJECT_ID) {
  const rawJson = (process.env.FIREBASE_SERVICE_ACCOUNT_JSON || "").trim();
  if (rawJson.length > 0) {
    const parsed = parseServiceAccountJsonString(rawJson);
    if (parsed && typeof parsed === "object") {
      const projectId2 = resolveCanonicalProjectId(
        parsed.project_id || process.env.FIREBASE_PROJECT_ID,
        defaultProjectId
      );
      const clientEmail2 = stripSurroundingQuotes(String(parsed.client_email || ""));
      const privateKey2 = stripSurroundingQuotes(String(parsed.private_key || "")).replace(/\\n/g, "\n").trim();
      if (projectId2 && clientEmail2 && privateKey2.includes("PRIVATE KEY")) {
        return {
          projectId: projectId2,
          clientEmail: clientEmail2,
          privateKey: privateKey2
        };
      }
    }
  }
  const projectId = resolveCanonicalProjectId(process.env.FIREBASE_PROJECT_ID, defaultProjectId);
  const clientEmail = stripSurroundingQuotes(String(process.env.FIREBASE_CLIENT_EMAIL || ""));
  const privateKey = stripSurroundingQuotes(String(process.env.FIREBASE_PRIVATE_KEY || "")).replace(/\\n/g, "\n").trim();
  if (projectId && clientEmail && privateKey.includes("PRIVATE KEY")) {
    return {
      projectId,
      clientEmail,
      privateKey
    };
  }
  return null;
}
function getAdminFirestore() {
  const creds = getServerServiceAccountCredentials(TARGET_FIREBASE_PROJECT_ID);
  if (!creds) {
    return null;
  }
  const targetDbId = resolveCanonicalDatabaseId(process.env.FIRESTORE_DATABASE_ID);
  const appName = `zoya-admin-${creds.projectId}`;
  if (!cachedAdminApp || cachedAdminProjectId !== creds.projectId) {
    const existing = getAdminApps().find((a) => a.name === appName);
    cachedAdminApp = existing || initializeAdminApp(
      {
        credential: cert({
          projectId: creds.projectId,
          clientEmail: creds.clientEmail,
          privateKey: creds.privateKey
        }),
        projectId: creds.projectId
      },
      appName
    );
    cachedAdminProjectId = creds.projectId;
    cachedAdminDb = null;
    adminDbConfigured = false;
  }
  if (!cachedAdminDb || cachedAdminDatabaseId !== targetDbId) {
    cachedAdminDb = targetDbId && targetDbId !== "(default)" ? getAdminFirestoreInstance(cachedAdminApp, targetDbId) : getAdminFirestoreInstance(cachedAdminApp);
    cachedAdminDatabaseId = targetDbId;
    if (!adminDbConfigured) {
      try {
        cachedAdminDb.settings({
          ignoreUndefinedProperties: true,
          preferRest: true
        });
      } catch {
      }
      adminDbConfigured = true;
    }
  }
  return {
    db: cachedAdminDb,
    projectId: creds.projectId,
    databaseId: targetDbId || TARGET_FIRESTORE_DATABASE_ID
  };
}
function extractBinaryBuffer(rawField) {
  if (!rawField) return null;
  if (Buffer.isBuffer(rawField)) {
    return rawField;
  }
  if (rawField instanceof Uint8Array) {
    return Buffer.from(rawField.buffer, rawField.byteOffset, rawField.byteLength);
  }
  if (typeof rawField.toUint8Array === "function") {
    const uint8 = rawField.toUint8Array();
    return Buffer.from(uint8.buffer, uint8.byteOffset, uint8.byteLength);
  }
  if (typeof rawField.toBuffer === "function") {
    return rawField.toBuffer();
  }
  return null;
}
function normalizeDocumentPayloadForAdminSdk(data) {
  const normalized = {};
  for (const [key, value] of Object.entries(data)) {
    if (value === void 0) continue;
    if (Buffer.isBuffer(value)) {
      normalized[key] = value;
    } else if (value instanceof Uint8Array) {
      normalized[key] = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    } else if (value && typeof value.toUint8Array === "function") {
      const uint8 = value.toUint8Array();
      normalized[key] = Buffer.from(uint8.buffer, uint8.byteOffset, uint8.byteLength);
    } else {
      normalized[key] = value;
    }
  }
  return normalized;
}
async function withFirestoreRetry(initialDb, operation) {
  try {
    return await operation(initialDb);
  } catch (firstErr) {
    resetAdminFirestoreCache();
    const freshInstance = getAdminFirestore();
    if (!freshInstance) {
      throw firstErr;
    }
    return await operation(freshInstance.db);
  }
}
async function getActiveServerFirestoreAdapter() {
  if (testAdapterOverride) {
    return testAdapterOverride;
  }
  const adminInstance = getAdminFirestore();
  if (!adminInstance) {
    const err = new Error(
      `Firebase Admin SDK for ${TARGET_FIREBASE_PROJECT_ID}/${TARGET_FIRESTORE_DATABASE_ID} is not configured: FIREBASE_SERVICE_ACCOUNT_JSON is required.`
    );
    err.code = "STORAGE_UNAVAILABLE";
    throw err;
  }
  const { db, projectId, databaseId } = adminInstance;
  return {
    backendType: "firebase-admin",
    projectId,
    databaseId,
    async getCollectionDocs(collectionName) {
      return withFirestoreRetry(db, async (activeDb) => {
        const snap = await activeDb.collection(collectionName).get();
        return snap.docs.map((d) => ({
          id: d.id,
          data: d.data() || {}
        }));
      });
    },
    async countCollectionDocs(collectionName) {
      return withFirestoreRetry(db, async (activeDb) => {
        const snap = await activeDb.collection(collectionName).count().get();
        return Number(snap.data().count) || 0;
      });
    },
    async getDocumentById(collectionName, docId) {
      return withFirestoreRetry(db, async (activeDb) => {
        const snap = await activeDb.collection(collectionName).doc(docId).get();
        return {
          exists: snap.exists,
          id: snap.id,
          data: snap.exists ? snap.data() || {} : void 0
        };
      });
    },
    async queryDocumentsEq(collectionName, field, value, maxResults = 1) {
      return withFirestoreRetry(db, async (activeDb) => {
        const snap = await activeDb.collection(collectionName).where(field, "==", value).limit(maxResults).get();
        return snap.docs.map((d) => ({
          id: d.id,
          data: d.data() || {}
        }));
      });
    },
    async setDocumentById(collectionName, docId, data, options) {
      const payload = normalizeDocumentPayloadForAdminSdk(data);
      return withFirestoreRetry(db, async (activeDb) => {
        if (options?.merge) {
          await activeDb.collection(collectionName).doc(docId).set(payload, { merge: true });
        } else {
          await activeDb.collection(collectionName).doc(docId).set(payload);
        }
      });
    },
    async deleteDocumentById(collectionName, docId) {
      return withFirestoreRetry(db, async (activeDb) => {
        await activeDb.collection(collectionName).doc(docId).delete();
      });
    },
    async runTransaction(updateFunction) {
      return withFirestoreRetry(db, async (activeDb) => {
        return activeDb.runTransaction(async (t) => {
          const txWrapper = {
            async get(collectionName, docId) {
              const docRef = activeDb.collection(collectionName).doc(docId);
              const snap = await t.get(docRef);
              return {
                exists: snap.exists,
                id: snap.id,
                data: snap.exists ? snap.data() || {} : void 0
              };
            },
            set(collectionName, docId, data, options) {
              const docRef = activeDb.collection(collectionName).doc(docId);
              const payload = normalizeDocumentPayloadForAdminSdk(data);
              if (options?.merge) {
                t.set(docRef, payload, { merge: true });
              } else {
                t.set(docRef, payload);
              }
            }
          };
          return updateFunction(txWrapper);
        });
      });
    }
  };
}
async function serverRunTransaction(updateFunction) {
  const adapter = await getActiveServerFirestoreAdapter();
  return adapter.runTransaction(updateFunction);
}
async function serverGetCollectionDocs(collectionName) {
  const adapter = await getActiveServerFirestoreAdapter();
  return adapter.getCollectionDocs(collectionName);
}
async function serverCountCollectionDocs(collectionName) {
  const adapter = await getActiveServerFirestoreAdapter();
  if (typeof adapter.countCollectionDocs === "function") {
    return adapter.countCollectionDocs(collectionName);
  }
  const docs = await adapter.getCollectionDocs(collectionName);
  return docs.length;
}
async function serverGetDocumentById(collectionName, docId) {
  const adapter = await getActiveServerFirestoreAdapter();
  return adapter.getDocumentById(collectionName, docId);
}
async function serverQueryDocumentsEq(collectionName, field, value, maxResults = 1) {
  const adapter = await getActiveServerFirestoreAdapter();
  return adapter.queryDocumentsEq(collectionName, field, value, maxResults);
}
async function serverSetDocumentById(collectionName, docId, data, options) {
  const adapter = await getActiveServerFirestoreAdapter();
  return adapter.setDocumentById(collectionName, docId, data, options);
}
async function serverDeleteDocumentById(collectionName, docId) {
  const adapter = await getActiveServerFirestoreAdapter();
  return adapter.deleteDocumentById(collectionName, docId);
}

// server/storage.ts
var APK_CHUNK_SIZE = 524288;
var IS_SERVERLESS = Boolean(
  process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.LAMBDA_TASK_ROOT
);
function getStoragePaths() {
  if (IS_SERVERLESS) {
    const tmpData = path.join("/tmp", "zoya-data");
    return {
      dataDir: tmpData,
      releasesFile: path.join(tmpData, "releases.json"),
      apksDir: path.join(tmpData, "apks")
    };
  }
  const localData = path.resolve(process.cwd(), ".data");
  return {
    dataDir: localData,
    releasesFile: path.join(localData, "releases.json"),
    apksDir: path.join(localData, "apks")
  };
}
function ensureDataDirs() {
  const { dataDir, apksDir } = getStoragePaths();
  try {
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }
    if (!fs.existsSync(apksDir)) {
      fs.mkdirSync(apksDir, { recursive: true });
    }
  } catch (err) {
    console.warn("Storage directory initialization notice:", err);
  }
}
function formatBytes(bytes) {
  if (bytes === 0) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + " " + sizes[i];
}
function isValidApkHeader(buffer) {
  return buffer.length >= 4 && buffer[0] === 80 && buffer[1] === 75 && buffer[2] === 3 && buffer[3] === 4;
}
var RELEASES_CACHE_TTL_MS = 6e4;
var releasesCache = null;
function logStorageNotice(context, err) {
  const errMessage = String(err?.message || err);
  if (errMessage.includes("FIREBASE_SERVICE_ACCOUNT_JSON is required")) {
    return;
  }
  const isQuota = err?.code === "resource-exhausted" || errMessage.includes("Quota limit exceeded");
  if (isQuota) {
    console.warn(`${context}: Daily free tier read/write quota limit reached. Using local/cached fallback.`);
  } else {
    console.warn(`${context}:`, err);
  }
}
async function getAllReleases() {
  if (releasesCache && Date.now() - releasesCache.cachedAt < RELEASES_CACHE_TTL_MS) {
    return releasesCache.data;
  }
  try {
    const docs = await serverGetCollectionDocs("releases");
    const releases = [];
    for (const docSnap of docs) {
      const data = docSnap.data;
      if (data && data.id) {
        releases.push(data);
      }
    }
    if (releases.length > 0) {
      releasesCache = { data: releases, cachedAt: Date.now() };
      return releases;
    }
  } catch (err) {
    logStorageNotice("Firestore read notice, checking local backup", err);
  }
  ensureDataDirs();
  const { releasesFile } = getStoragePaths();
  if (fs.existsSync(releasesFile)) {
    try {
      const raw = fs.readFileSync(releasesFile, "utf-8");
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        releasesCache = { data: parsed, cachedAt: Date.now() };
        return parsed;
      }
    } catch {
    }
  }
  return releasesCache ? releasesCache.data : [];
}
async function getPublishedReleases() {
  const all = await getAllReleases();
  return all.filter((r) => r.isPublished).sort((a, b) => b.versionCode - a.versionCode);
}
async function getLatestPublishedRelease() {
  const published = await getPublishedReleases();
  return published.length > 0 ? published[0] : null;
}
async function getReleaseById(id) {
  if (!id) return null;
  try {
    const docSnap = await serverGetDocumentById("releases", id);
    if (docSnap.exists && docSnap.data) {
      return docSnap.data;
    }
  } catch (err) {
    logStorageNotice("Firestore getDoc notice, falling back to getAllReleases", err);
  }
  const all = await getAllReleases();
  return all.find((r) => r.id === id) || null;
}
async function saveRelease(release) {
  const rawRelease = {
    ...release,
    updatedAt: (/* @__PURE__ */ new Date()).toISOString()
  };
  const updatedRelease = Object.fromEntries(
    Object.entries(rawRelease).filter(([, v]) => v !== void 0)
  );
  await serverSetDocumentById("releases", updatedRelease.id, updatedRelease);
  if (releasesCache) {
    const existingIdx = releasesCache.data.findIndex((r) => r.id === updatedRelease.id);
    if (existingIdx >= 0) {
      const nextData = [...releasesCache.data];
      nextData[existingIdx] = updatedRelease;
      releasesCache = { data: nextData, cachedAt: Date.now() };
    } else {
      releasesCache = { data: [...releasesCache.data, updatedRelease], cachedAt: Date.now() };
    }
  }
  if (!IS_SERVERLESS) {
    try {
      ensureDataDirs();
      const { releasesFile } = getStoragePaths();
      let localList = [];
      if (releasesCache) {
        localList = [...releasesCache.data];
      } else if (fs.existsSync(releasesFile)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(releasesFile, "utf-8"));
          if (Array.isArray(parsed)) {
            localList = parsed;
          }
        } catch {
        }
      }
      const index = localList.findIndex((r) => r.id === updatedRelease.id);
      if (index >= 0) {
        localList[index] = updatedRelease;
      } else {
        localList.push(updatedRelease);
      }
      fs.writeFileSync(releasesFile, JSON.stringify(localList, null, 2), "utf-8");
    } catch (err) {
      console.warn("Local releases backup write notice:", err);
    }
  }
}
async function updateReleaseNotificationMetadata(releaseId, notificationSentAt, notificationMessageId) {
  if (!releaseId || !notificationSentAt) return;
  const updatedAt = (/* @__PURE__ */ new Date()).toISOString();
  const patch = {
    notificationSentAt,
    updatedAt
  };
  if (notificationMessageId !== void 0) {
    patch.notificationMessageId = notificationMessageId;
  }
  await serverSetDocumentById("releases", releaseId, patch, { merge: true });
  if (releasesCache) {
    const idx = releasesCache.data.findIndex((r) => r.id === releaseId);
    if (idx >= 0) {
      const nextData = [...releasesCache.data];
      nextData[idx] = {
        ...nextData[idx],
        notificationSentAt,
        ...notificationMessageId !== void 0 ? { notificationMessageId } : {},
        updatedAt
      };
      releasesCache = { data: nextData, cachedAt: Date.now() };
    }
  }
  if (!IS_SERVERLESS) {
    try {
      ensureDataDirs();
      const { releasesFile } = getStoragePaths();
      if (fs.existsSync(releasesFile)) {
        const parsed = JSON.parse(fs.readFileSync(releasesFile, "utf-8"));
        if (Array.isArray(parsed)) {
          const idx = parsed.findIndex((r) => r && r.id === releaseId);
          if (idx >= 0) {
            parsed[idx] = {
              ...parsed[idx],
              notificationSentAt,
              ...notificationMessageId !== void 0 ? { notificationMessageId } : {},
              updatedAt
            };
            fs.writeFileSync(releasesFile, JSON.stringify(parsed, null, 2), "utf-8");
          }
        }
      }
    } catch {
    }
  }
}
async function updateReleaseGitHubMetadata(releaseId, meta) {
  if (!releaseId) return;
  const updatedAt = (/* @__PURE__ */ new Date()).toISOString();
  const patch = {
    githubReleaseId: meta.githubReleaseId,
    githubAssetId: meta.githubAssetId,
    githubTagName: meta.githubTagName,
    githubDownloadUrl: meta.githubDownloadUrl,
    storageBackend: meta.storageBackend || "github",
    updatedAt
  };
  await serverSetDocumentById("releases", releaseId, patch, { merge: true });
  if (releasesCache) {
    const idx = releasesCache.data.findIndex((r) => r.id === releaseId);
    if (idx >= 0) {
      const nextData = [...releasesCache.data];
      nextData[idx] = {
        ...nextData[idx],
        ...patch
      };
      releasesCache = { data: nextData, cachedAt: Date.now() };
    }
  }
  if (!IS_SERVERLESS) {
    try {
      ensureDataDirs();
      const { releasesFile } = getStoragePaths();
      if (fs.existsSync(releasesFile)) {
        const parsed = JSON.parse(fs.readFileSync(releasesFile, "utf-8"));
        if (Array.isArray(parsed)) {
          const idx = parsed.findIndex((r) => r && r.id === releaseId);
          if (idx >= 0) {
            parsed[idx] = {
              ...parsed[idx],
              ...patch
            };
            fs.writeFileSync(releasesFile, JSON.stringify(parsed, null, 2), "utf-8");
          }
        }
      }
    } catch {
    }
  }
}
async function deleteStoredChunks(storageKey, totalChunks) {
  if (!storageKey || totalChunks <= 0) return;
  try {
    const delPromises = [];
    for (let i = 0; i < totalChunks; i++) {
      delPromises.push(serverDeleteDocumentById("apk_chunks", `${storageKey}_chunk_${i}`));
    }
    await Promise.allSettled(delPromises);
  } catch (err) {
    console.warn("Firestore apk_chunks cleanup notice:", err);
  }
}
async function deleteRelease(id) {
  if (!id) return false;
  const existingRecord = await getReleaseById(id);
  if (!existingRecord) return false;
  try {
    await serverDeleteDocumentById("releases", id);
  } catch (err) {
    console.error("Firestore deleteRelease error:", err);
  }
  if (releasesCache) {
    releasesCache = {
      data: releasesCache.data.filter((r) => r.id !== id),
      cachedAt: Date.now()
    };
  }
  if (existingRecord.storageKey) {
    try {
      let totalChunks = existingRecord.chunkCount || 0;
      if (!totalChunks) {
        const chunk0 = await serverGetDocumentById("apk_chunks", `${existingRecord.storageKey}_chunk_0`);
        if (chunk0.exists && chunk0.data) {
          totalChunks = Number(chunk0.data.totalChunks) || 1;
        }
      }
      if (totalChunks > 0) {
        const delPromises = [];
        for (let i = 0; i < totalChunks; i++) {
          delPromises.push(
            serverDeleteDocumentById("apk_chunks", `${existingRecord.storageKey}_chunk_${i}`)
          );
        }
        await Promise.allSettled(delPromises);
      }
    } catch (err) {
      console.warn("Firestore apk_chunks cleanup notice:", err);
    }
  }
  ensureDataDirs();
  const { apksDir, releasesFile } = getStoragePaths();
  if (existingRecord.storageKey) {
    const filePath = path.join(apksDir, existingRecord.storageKey);
    if (fs.existsSync(filePath)) {
      try {
        fs.unlinkSync(filePath);
      } catch (e) {
        console.warn("Could not delete local APK file:", e);
      }
    }
  }
  if (!IS_SERVERLESS) {
    try {
      if (fs.existsSync(releasesFile)) {
        const parsed = JSON.parse(fs.readFileSync(releasesFile, "utf-8"));
        if (Array.isArray(parsed)) {
          const filtered = parsed.filter((r) => r && r.id !== id);
          fs.writeFileSync(releasesFile, JSON.stringify(filtered, null, 2), "utf-8");
        }
      }
    } catch (err) {
      console.warn("Local releases backup update notice:", err);
    }
  }
  return true;
}
var CHUNK_READ_BATCH_SIZE = 15;
var MAX_CHUNK_READ_ATTEMPTS = 3;
async function readChunkDocumentWithRetry(storageKey, idx) {
  const docId = `${storageKey}_chunk_${idx}`;
  let lastErr = null;
  for (let attempt = 1; attempt <= MAX_CHUNK_READ_ATTEMPTS; attempt++) {
    try {
      return await serverGetDocumentById("apk_chunks", docId);
    } catch (err) {
      lastErr = err;
      if (attempt < MAX_CHUNK_READ_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, 40 * attempt));
      }
    }
  }
  throw lastErr;
}
async function storeApkChunk(storageKey, index, totalChunks, chunkBuffer, expectedSize, expectedChunkSha256) {
  if (!storageKey) {
    throw new Error("storageKey is required for chunk storage.");
  }
  if (!Number.isInteger(index) || index < 0 || !Number.isInteger(totalChunks) || totalChunks <= 0 || index >= totalChunks) {
    throw new Error(`Invalid chunk coordinates: index=${index}, totalChunks=${totalChunks}.`);
  }
  if (!chunkBuffer || chunkBuffer.length === 0) {
    throw new Error(`Chunk ${index + 1}/${totalChunks} is empty.`);
  }
  if (chunkBuffer.length > APK_CHUNK_SIZE) {
    throw new Error(
      `Chunk ${index + 1}/${totalChunks} size (${chunkBuffer.length} bytes) exceeds the 512 KB (${APK_CHUNK_SIZE} bytes) chunk architecture limit.`
    );
  }
  if (index < totalChunks - 1 && chunkBuffer.length !== APK_CHUNK_SIZE) {
    throw new Error(
      `Non-final chunk ${index + 1}/${totalChunks} must be exactly ${APK_CHUNK_SIZE} bytes (received ${chunkBuffer.length} bytes).`
    );
  }
  if (typeof expectedSize === "number" && Number.isFinite(expectedSize) && expectedSize > 0) {
    if (chunkBuffer.length !== expectedSize) {
      throw new Error(
        `Chunk ${index + 1}/${totalChunks} truncated in transit: expected ${expectedSize} bytes, received ${chunkBuffer.length} bytes.`
      );
    }
  }
  if (expectedChunkSha256) {
    const actualSha256 = crypto.createHash("sha256").update(chunkBuffer).digest("hex").toLowerCase();
    if (actualSha256 !== expectedChunkSha256.trim().toLowerCase()) {
      throw new Error(
        `Chunk ${index + 1}/${totalChunks} SHA-256 mismatch: data corrupted in transit.`
      );
    }
  }
  if (index === 0 && !isValidApkHeader(chunkBuffer)) {
    throw new Error("Invalid APK file: Header does not match Android Package / ZIP format (magic bytes PK\\x03\\x04).");
  }
  const binarySlice = Buffer.from(chunkBuffer.buffer, chunkBuffer.byteOffset, chunkBuffer.byteLength);
  const chunkSha256 = crypto.createHash("sha256").update(binarySlice).digest("hex");
  await serverSetDocumentById("apk_chunks", `${storageKey}_chunk_${index}`, {
    storageKey,
    index,
    totalChunks,
    size: binarySlice.length,
    sha256: chunkSha256,
    data: binarySlice,
    createdAt: (/* @__PURE__ */ new Date()).toISOString()
  });
}
async function getUploadedChunkIndices(storageKey, totalChunks) {
  if (!storageKey || !Number.isInteger(totalChunks) || totalChunks <= 0) {
    return [];
  }
  const uploaded = [];
  for (let batchStart = 0; batchStart < totalChunks; batchStart += CHUNK_READ_BATCH_SIZE) {
    const batchEnd = Math.min(batchStart + CHUNK_READ_BATCH_SIZE, totalChunks);
    const indices = Array.from({ length: batchEnd - batchStart }, (_, i) => batchStart + i);
    const snaps = await Promise.all(
      indices.map((idx) => readChunkDocumentWithRetry(storageKey, idx))
    );
    for (let k = 0; k < snaps.length; k++) {
      const idx = indices[k];
      const snap = snaps[k];
      if (!snap.exists || !snap.data) continue;
      if (typeof snap.data.totalChunks === "number" && snap.data.totalChunks !== totalChunks) continue;
      if (typeof snap.data.index === "number" && snap.data.index !== idx) continue;
      if (typeof snap.data.storageKey === "string" && snap.data.storageKey !== storageKey) continue;
      const buf = extractBinaryBuffer(snap.data.data);
      if (!buf || buf.length === 0 || buf.length > APK_CHUNK_SIZE) continue;
      if (idx < totalChunks - 1 && buf.length !== APK_CHUNK_SIZE) continue;
      if (typeof snap.data.size === "number" && snap.data.size !== buf.length) continue;
      if (idx === 0 && !isValidApkHeader(buf)) continue;
      uploaded.push(idx);
    }
  }
  return uploaded;
}
async function verifyAndAssembleStoredChunks(storageKey, totalChunks, expectedFileSize) {
  if (!storageKey || !Number.isInteger(totalChunks) || totalChunks <= 0) {
    return {
      verified: false,
      missingChunks: [],
      corruptedChunks: [],
      actualTotalSize: 0,
      reason: "Invalid storageKey or totalChunks parameter."
    };
  }
  const missingChunks = [];
  const corruptedChunks = [];
  const chunkBuffers = new Array(totalChunks);
  let actualTotalSize = 0;
  try {
    for (let batchStart = 0; batchStart < totalChunks; batchStart += CHUNK_READ_BATCH_SIZE) {
      const batchEnd = Math.min(batchStart + CHUNK_READ_BATCH_SIZE, totalChunks);
      const indices = Array.from({ length: batchEnd - batchStart }, (_, i) => batchStart + i);
      const snaps = await Promise.all(
        indices.map((idx) => readChunkDocumentWithRetry(storageKey, idx))
      );
      for (let k = 0; k < snaps.length; k++) {
        const idx = indices[k];
        const snap = snaps[k];
        if (!snap.exists || !snap.data) {
          missingChunks.push(idx);
          continue;
        }
        if (typeof snap.data.totalChunks === "number" && snap.data.totalChunks !== totalChunks || typeof snap.data.index === "number" && snap.data.index !== idx || typeof snap.data.storageKey === "string" && snap.data.storageKey !== storageKey) {
          corruptedChunks.push(idx);
          continue;
        }
        const buf = extractBinaryBuffer(snap.data.data);
        if (!buf || buf.length === 0 || buf.length > APK_CHUNK_SIZE) {
          corruptedChunks.push(idx);
          continue;
        }
        if (idx < totalChunks - 1 && buf.length !== APK_CHUNK_SIZE) {
          corruptedChunks.push(idx);
          continue;
        }
        if (typeof snap.data.size === "number" && snap.data.size !== buf.length) {
          corruptedChunks.push(idx);
          continue;
        }
        if (typeof snap.data.sha256 === "string" && snap.data.sha256.length === 64) {
          const actualChunkSha = crypto.createHash("sha256").update(buf).digest("hex").toLowerCase();
          if (actualChunkSha !== snap.data.sha256.toLowerCase()) {
            corruptedChunks.push(idx);
            continue;
          }
        }
        if (idx === 0 && !isValidApkHeader(buf)) {
          corruptedChunks.push(idx);
          continue;
        }
        chunkBuffers[idx] = buf;
        actualTotalSize += buf.length;
      }
    }
    if (missingChunks.length > 0 || corruptedChunks.length > 0) {
      const details = [];
      if (missingChunks.length > 0) {
        details.push(`missing chunk indices [${missingChunks.slice(0, 10).join(", ")}${missingChunks.length > 10 ? "..." : ""}]`);
      }
      if (corruptedChunks.length > 0) {
        details.push(`corrupted chunk indices [${corruptedChunks.slice(0, 10).join(", ")}${corruptedChunks.length > 10 ? "..." : ""}]`);
      }
      return {
        verified: false,
        missingChunks,
        corruptedChunks,
        actualTotalSize,
        reason: `APK chunk verification failed (${details.join("; ")}).`
      };
    }
    if (typeof expectedFileSize === "number" && expectedFileSize > 0 && actualTotalSize !== expectedFileSize) {
      return {
        verified: false,
        missingChunks: [],
        corruptedChunks: [],
        actualTotalSize,
        reason: `Assembled APK size (${actualTotalSize} bytes) does not match expected file size (${expectedFileSize} bytes).`
      };
    }
    const fullBuffer = Buffer.concat(chunkBuffers, actualTotalSize);
    if (!isValidApkHeader(fullBuffer)) {
      return {
        verified: false,
        missingChunks: [],
        corruptedChunks: [0],
        actualTotalSize,
        reason: "Reassembled APK header does not match Android Package / ZIP format."
      };
    }
    try {
      ensureDataDirs();
      const { apksDir } = getStoragePaths();
      const localPath = path.join(apksDir, storageKey);
      fs.writeFileSync(localPath, fullBuffer);
    } catch {
    }
    return {
      verified: true,
      missingChunks: [],
      corruptedChunks: [],
      actualTotalSize,
      apkBuffer: fullBuffer
    };
  } catch (err) {
    console.error("Error verifying and assembling stored APK chunks:", err);
    return {
      verified: false,
      missingChunks,
      corruptedChunks,
      actualTotalSize,
      reason: err instanceof Error ? err.message : "Unexpected Firestore error while verifying APK chunks."
    };
  }
}
async function hasApkBinary(release) {
  if (!release || !release.storageKey) return false;
  try {
    const chunk0Snap = await serverGetDocumentById("apk_chunks", `${release.storageKey}_chunk_0`);
    if (chunk0Snap.exists && chunk0Snap.data) {
      const bytes = extractBinaryBuffer(chunk0Snap.data.data);
      if (bytes && isValidApkHeader(bytes)) {
        return true;
      }
    }
  } catch (err) {
    logStorageNotice("hasApkBinary Firestore notice", err);
  }
  const bundledFile = path.resolve(process.cwd(), ".data", "apks", release.storageKey);
  if (fs.existsSync(bundledFile)) {
    return true;
  }
  return false;
}
async function resolveReleaseBinaryVerified(release) {
  if (!release || typeof release !== "object") {
    return false;
  }
  if (typeof release.storageKey !== "string" || !release.storageKey.trim()) {
    return false;
  }
  if (release.binaryVerified === false) {
    return false;
  }
  const hasValidMetadata = typeof release.id === "string" && release.id.trim().length > 0 && typeof release.versionName === "string" && release.versionName.trim().length > 0 && typeof release.versionCode === "number" && Number.isInteger(release.versionCode) && release.versionCode > 0 && typeof release.fileSize === "number" && release.fileSize > 0 && typeof release.downloadUrl === "string" && release.downloadUrl.trim().length > 0;
  if (release.binaryVerified === true && hasValidMetadata) {
    return true;
  }
  return hasApkBinary(release);
}
async function storeApkBuffer(buffer, originalFilename) {
  if (!isValidApkHeader(buffer)) {
    throw new Error("Invalid APK file: Header does not match Android Package / ZIP format (magic bytes PK\\x03\\x04).");
  }
  const sha256 = crypto.createHash("sha256").update(buffer).digest("hex");
  const fileSize = buffer.length;
  const fileSizeFormatted = formatBytes(fileSize);
  const safeBase = path.basename(originalFilename).replace(/[^a-zA-Z0-9._-]/g, "_");
  const storageKey = `${Date.now()}-${safeBase}`;
  const storagePath = `apk_chunks/${storageKey}`;
  const totalChunks = Math.ceil(buffer.length / APK_CHUNK_SIZE);
  for (let i = 0; i < totalChunks; i += 3) {
    const batchPromises = [];
    for (let j = i; j < Math.min(i + 3, totalChunks); j++) {
      const slice = buffer.subarray(j * APK_CHUNK_SIZE, Math.min((j + 1) * APK_CHUNK_SIZE, buffer.length));
      batchPromises.push(storeApkChunk(storageKey, j, totalChunks, slice));
    }
    await Promise.all(batchPromises);
  }
  try {
    ensureDataDirs();
    const { apksDir } = getStoragePaths();
    const targetPath = path.join(apksDir, storageKey);
    fs.writeFileSync(targetPath, buffer);
  } catch (err) {
    console.warn("Local APK cache write notice:", err);
  }
  return {
    storageKey,
    storagePath,
    chunkCount: totalChunks,
    fileSize,
    fileSizeFormatted,
    sha256
  };
}
async function getApkBuffer(storageKey, storagePath, chunkCount) {
  if (!storageKey) return null;
  ensureDataDirs();
  const { apksDir } = getStoragePaths();
  const localPath = path.join(apksDir, storageKey);
  if (fs.existsSync(localPath)) {
    try {
      const cached = fs.readFileSync(localPath);
      if (isValidApkHeader(cached)) {
        return cached;
      }
    } catch (e) {
      console.warn("Local APK cache read error:", e);
    }
  }
  const bundledFile = path.resolve(process.cwd(), ".data", "apks", storageKey);
  if (fs.existsSync(bundledFile)) {
    try {
      const bundled = fs.readFileSync(bundledFile);
      if (isValidApkHeader(bundled)) {
        return bundled;
      }
    } catch (e) {
      console.warn("Bundled APK read error:", e);
    }
  }
  try {
    let total = chunkCount && chunkCount > 0 ? chunkCount : 0;
    if (!total) {
      const snap0 = await serverGetDocumentById("apk_chunks", `${storageKey}_chunk_0`);
      if (snap0.exists && snap0.data) {
        total = Number(snap0.data.totalChunks) || 1;
      }
    }
    if (total > 0) {
      const report = await verifyAndAssembleStoredChunks(storageKey, total);
      if (report.verified && report.apkBuffer) {
        return report.apkBuffer;
      }
    }
  } catch (err) {
    console.error(`Firestore apk_chunks download error for ${storageKey}:`, err);
  }
  return null;
}

// server/githubReleases.ts
var DEFAULT_GITHUB_RELEASES_OWNER = "riyajul-raja";
var DEFAULT_GITHUB_RELEASES_REPO = "Zoya-Releases";
var GitHubReleasesError = class extends Error {
  constructor(message, status = 502, code = "GITHUB_RELEASES_ERROR") {
    super(message);
    this.name = "GitHubReleasesError";
    this.status = status;
    this.code = code;
  }
};
var testAdapterOverride2 = null;
function stripSurroundingQuotes2(raw) {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') || trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}
function redactSecrets(message, token) {
  let clean = String(message || "Unknown GitHub Releases error");
  if (token && token.length >= 4) {
    clean = clean.split(token).join("[REDACTED_GITHUB_TOKEN]");
  }
  return clean.replace(/gh[pousr]_[A-Za-z0-9_]+/g, "[REDACTED_GITHUB_TOKEN]");
}
function getGitHubReleasesConfig() {
  const token = stripSurroundingQuotes2(String(process.env.GITHUB_RELEASES_TOKEN || ""));
  const owner = stripSurroundingQuotes2(String(process.env.GITHUB_RELEASES_OWNER || "")) || DEFAULT_GITHUB_RELEASES_OWNER;
  const repo = stripSurroundingQuotes2(String(process.env.GITHUB_RELEASES_REPO || "")) || DEFAULT_GITHUB_RELEASES_REPO;
  const isPlaceholder = !token || token.startsWith("CHANGE_ME") || token === "YOUR_GITHUB_TOKEN";
  return {
    configured: Boolean(!isPlaceholder && owner && repo),
    owner,
    repo,
    token: isPlaceholder ? "" : token
  };
}
function buildGitHubReleaseTagName(versionName, versionCode) {
  const cleanVersion = (versionName || "0.0.0").trim().replace(/[^a-zA-Z0-9._-]/g, "-");
  return `v${cleanVersion}-b${Number(versionCode) || 0}`;
}
function buildGitHubAssetFileName(versionName) {
  const cleanVersion = (versionName || "latest").trim().replace(/[^a-zA-Z0-9._-]/g, "-");
  return `zoya-assistant-${cleanVersion}.apk`;
}
function buildGitHubHeaders(token, extra) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "Zoya-Release-Manager/1.0",
    ...extra || {}
  };
}
function createLiveGitHubReleasesAdapter(config) {
  const apiBase = `https://api.github.com/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}`;
  const uploadBase = `https://uploads.github.com/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}`;
  const parseGitHubJson = async (res, context) => {
    const text = await res.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!res.ok) {
      const apiMsg = parsed && typeof parsed.message === "string" ? parsed.message : `HTTP ${res.status}`;
      const safeMsg = redactSecrets(`${context} failed (${res.status}): ${apiMsg}`, config.token);
      const status = res.status === 401 || res.status === 403 ? 502 : 502;
      const code = res.status === 401 || res.status === 403 ? "GITHUB_AUTH_FAILED" : "GITHUB_API_ERROR";
      throw new GitHubReleasesError(safeMsg, status, code);
    }
    return parsed;
  };
  return {
    async findReleaseById(releaseId) {
      if (!Number.isInteger(releaseId) || releaseId <= 0) return null;
      const res = await fetch(`${apiBase}/releases/${releaseId}`, {
        method: "GET",
        headers: buildGitHubHeaders(config.token)
      });
      if (res.status === 404) {
        return null;
      }
      return await parseGitHubJson(res, "GitHub findReleaseById");
    },
    async findReleaseByTag(tagName) {
      if (!tagName) return null;
      const res = await fetch(`${apiBase}/releases?per_page=50`, {
        method: "GET",
        headers: buildGitHubHeaders(config.token)
      });
      const list = await parseGitHubJson(res, "GitHub listReleases");
      if (!Array.isArray(list)) {
        return null;
      }
      const match = list.find(
        (item) => item && typeof item.tag_name === "string" && item.tag_name === tagName
      );
      return match || null;
    },
    async createDraftRelease(params) {
      const res = await fetch(`${apiBase}/releases`, {
        method: "POST",
        headers: buildGitHubHeaders(config.token, {
          "Content-Type": "application/json; charset=utf-8"
        }),
        body: JSON.stringify({
          tag_name: params.tagName,
          name: params.name,
          body: params.body,
          draft: true,
          prerelease: false
        })
      });
      return await parseGitHubJson(res, "GitHub createDraftRelease");
    },
    async deleteReleaseAsset(assetId) {
      if (!Number.isInteger(assetId) || assetId <= 0) return;
      const res = await fetch(`${apiBase}/releases/assets/${assetId}`, {
        method: "DELETE",
        headers: buildGitHubHeaders(config.token)
      });
      if (res.status === 404 || res.status === 204) {
        return;
      }
      await parseGitHubJson(res, "GitHub deleteReleaseAsset");
    },
    async uploadReleaseAsset(params) {
      const url = `${uploadBase}/releases/${params.releaseId}/assets?name=${encodeURIComponent(params.assetName)}`;
      const res = await fetch(url, {
        method: "POST",
        headers: buildGitHubHeaders(config.token, {
          "Content-Type": "application/vnd.android.package-archive",
          "Content-Length": String(params.apkBuffer.length)
        }),
        body: new Uint8Array(
          params.apkBuffer.buffer,
          params.apkBuffer.byteOffset,
          params.apkBuffer.byteLength
        )
      });
      return await parseGitHubJson(res, "GitHub uploadReleaseAsset");
    },
    async setReleaseDraftState(releaseId, draft) {
      const res = await fetch(`${apiBase}/releases/${releaseId}`, {
        method: "PATCH",
        headers: buildGitHubHeaders(config.token, {
          "Content-Type": "application/json; charset=utf-8"
        }),
        body: JSON.stringify({
          draft,
          prerelease: false
        })
      });
      return await parseGitHubJson(
        res,
        `GitHub setReleaseDraftState(draft=${draft})`
      );
    },
    async deleteRelease(releaseId, tagName) {
      if (Number.isInteger(releaseId) && releaseId > 0) {
        const res = await fetch(`${apiBase}/releases/${releaseId}`, {
          method: "DELETE",
          headers: buildGitHubHeaders(config.token)
        });
        if (!res.ok && res.status !== 404 && res.status !== 204) {
          await parseGitHubJson(res, "GitHub deleteRelease");
        }
      }
      if (tagName) {
        try {
          await fetch(`${apiBase}/git/refs/tags/${encodeURIComponent(tagName)}`, {
            method: "DELETE",
            headers: buildGitHubHeaders(config.token)
          });
        } catch {
        }
      }
    },
    async resolveDownloadRedirectUrl(githubDownloadUrl, method) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2e3);
      try {
        const res = await fetch(githubDownloadUrl, {
          method,
          redirect: "manual",
          headers: {
            "User-Agent": "Zoya-Download-Resolver/1.0"
          },
          signal: controller.signal
        });
        const location = res.headers.get("location");
        if ((res.status === 301 || res.status === 302 || res.status === 307 || res.status === 308) && location && location.startsWith("https://")) {
          return location;
        }
      } catch {
      } finally {
        clearTimeout(timer);
      }
      return githubDownloadUrl;
    }
  };
}
function getActiveGitHubReleasesAdapter() {
  if (testAdapterOverride2) {
    return testAdapterOverride2;
  }
  const config = getGitHubReleasesConfig();
  if (!config.configured) {
    throw new GitHubReleasesError(
      "Cannot publish release: GitHub Releases storage credentials (GITHUB_RELEASES_TOKEN) are not configured on the server.",
      503,
      "GITHUB_STORAGE_NOT_CONFIGURED"
    );
  }
  return createLiveGitHubReleasesAdapter(config);
}
async function uploadAndVerifyGitHubDraftReleaseAsset(input) {
  const adapter = getActiveGitHubReleasesAdapter();
  const tagName = buildGitHubReleaseTagName(input.versionName, input.versionCode);
  const assetName = buildGitHubAssetFileName(input.versionName);
  if (!input.apkBuffer || input.apkBuffer.length <= 0) {
    throw new GitHubReleasesError("Cannot upload empty APK buffer to GitHub Releases.", 400, "INVALID_APK_BUFFER");
  }
  if (input.expectedFileSize > 0 && input.apkBuffer.length !== input.expectedFileSize) {
    throw new GitHubReleasesError(
      `APK buffer size (${input.apkBuffer.length} bytes) does not match expected release size (${input.expectedFileSize} bytes).`,
      400,
      "APK_SIZE_MISMATCH"
    );
  }
  let release = null;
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
      input.releaseNotes ? `
${input.releaseNotes}` : ""
    ].filter(Boolean).join("\n");
    release = await adapter.createDraftRelease({
      tagName,
      name: `Zoya AI Assistant v${input.versionName}`,
      body: releaseBody
    });
  }
  const existingAssets = Array.isArray(release.assets) ? release.assets : [];
  let verifiedAsset = null;
  let reusedExistingAsset = false;
  for (const asset of existingAssets) {
    if (!asset || typeof asset.id !== "number") continue;
    const isSameAssetName = asset.name === assetName || asset.name.toLowerCase().endsWith(".apk");
    if (!isSameAssetName) continue;
    if (asset.name === assetName && asset.state === "uploaded" && Number(asset.size) === input.apkBuffer.length && typeof asset.browser_download_url === "string" && asset.browser_download_url.startsWith("https://")) {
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
      apkBuffer: input.apkBuffer
    });
    const actualSize = Number(uploaded?.size);
    const actualState = String(uploaded?.state || "");
    const downloadUrl = String(uploaded?.browser_download_url || "").trim();
    if (!uploaded || actualState !== "uploaded" || actualSize !== input.apkBuffer.length || !downloadUrl.startsWith("https://")) {
      if (uploaded && typeof uploaded.id === "number") {
        try {
          await adapter.deleteReleaseAsset(uploaded.id);
        } catch {
        }
      }
      throw new GitHubReleasesError(
        `GitHub Releases asset verification failed: expected state="uploaded" and size=${input.apkBuffer.length}, got state="${actualState}" and size=${actualSize}.`,
        502,
        "GITHUB_ASSET_VERIFICATION_FAILED"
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
    reusedExistingAsset
  };
}
async function finalizeGitHubReleasePublication(githubReleaseId) {
  const adapter = getActiveGitHubReleasesAdapter();
  const updated = await adapter.setReleaseDraftState(githubReleaseId, false);
  if (!updated || updated.draft !== false) {
    throw new GitHubReleasesError(
      "GitHub Release remained in draft state after publish request.",
      502,
      "GITHUB_PUBLISH_STATE_ERROR"
    );
  }
  return updated;
}
async function revertGitHubReleaseToDraft(githubReleaseId) {
  if (!Number.isInteger(githubReleaseId) || githubReleaseId <= 0) return;
  try {
    const adapter = getActiveGitHubReleasesAdapter();
    await adapter.setReleaseDraftState(githubReleaseId, true);
  } catch (err) {
    const cfg = getGitHubReleasesConfig();
    console.error(
      "GitHub reverse compensation (revert to draft) notice:",
      redactSecrets(err instanceof Error ? err.message : String(err), cfg.token)
    );
  }
}
async function resolveGitHubAssetRedirectUrl(githubDownloadUrl, method = "GET") {
  const cleanUrl = (githubDownloadUrl || "").trim();
  if (!cleanUrl.startsWith("https://")) {
    throw new GitHubReleasesError("Invalid GitHub download URL.", 500, "INVALID_GITHUB_DOWNLOAD_URL");
  }
  if (testAdapterOverride2 && typeof testAdapterOverride2.resolveDownloadRedirectUrl === "function") {
    return testAdapterOverride2.resolveDownloadRedirectUrl(cleanUrl, method);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2e3);
  try {
    const res = await fetch(cleanUrl, {
      method,
      redirect: "manual",
      headers: {
        "User-Agent": "Zoya-Download-Resolver/1.0"
      },
      signal: controller.signal
    });
    const location = res.headers.get("location");
    if ((res.status === 301 || res.status === 302 || res.status === 307 || res.status === 308) && location && location.startsWith("https://")) {
      return location;
    }
  } catch {
  } finally {
    clearTimeout(timer);
  }
  return cleanUrl;
}
async function verifyGitHubReleasesConnectionReadOnly() {
  const config = getGitHubReleasesConfig();
  if (!config.configured) {
    return {
      status: "FAIL",
      pass: false,
      configured: false,
      owner: config.owner,
      repo: config.repo,
      repoAccessible: false,
      visibility: null,
      contentsRead: false,
      contentsWrite: false,
      releasesEndpointAccessible: false,
      reason: "GITHUB_RELEASES_TOKEN is not configured in server environment variables."
    };
  }
  const apiBase = `https://api.github.com/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}`;
  const headers = buildGitHubHeaders(config.token);
  try {
    const repoRes = await fetch(apiBase, {
      method: "GET",
      headers
    });
    const repoText = await repoRes.text();
    let repoJson = null;
    try {
      repoJson = repoText ? JSON.parse(repoText) : null;
    } catch {
      repoJson = null;
    }
    if (!repoRes.ok) {
      const apiMsg = repoJson && typeof repoJson.message === "string" ? repoJson.message : `HTTP ${repoRes.status}`;
      return {
        status: "FAIL",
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
        )
      };
    }
    const fullName = String(repoJson?.full_name || "");
    const expectedFullName = `${config.owner}/${config.repo}`;
    const repoAccessible = fullName.toLowerCase() === expectedFullName.toLowerCase();
    const visibility = typeof repoJson?.visibility === "string" ? repoJson.visibility : repoJson?.private === false ? "public" : repoJson?.private === true ? "private" : null;
    const perms = repoJson && typeof repoJson.permissions === "object" && repoJson.permissions || {};
    const contentsRead = Boolean(
      perms.pull === true || perms.push === true || perms.admin === true || perms.maintain === true
    );
    const contentsWrite = Boolean(
      perms.push === true || perms.admin === true || perms.maintain === true
    );
    const releasesRes = await fetch(`${apiBase}/releases?per_page=1`, {
      method: "GET",
      headers
    });
    const releasesText = await releasesRes.text();
    let releasesJson = null;
    try {
      releasesJson = releasesText ? JSON.parse(releasesText) : null;
    } catch {
      releasesJson = null;
    }
    const releasesEndpointAccessible = Boolean(releasesRes.ok && Array.isArray(releasesJson));
    if (!repoAccessible) {
      return {
        status: "FAIL",
        pass: false,
        configured: true,
        owner: config.owner,
        repo: config.repo,
        repoAccessible: false,
        visibility,
        contentsRead,
        contentsWrite,
        releasesEndpointAccessible,
        reason: `Repository mismatch: expected "${expectedFullName}", got "${fullName || "unknown"}".`
      };
    }
    if (!contentsRead || !contentsWrite) {
      return {
        status: "FAIL",
        pass: false,
        configured: true,
        owner: config.owner,
        repo: config.repo,
        repoAccessible: true,
        visibility,
        contentsRead,
        contentsWrite,
        releasesEndpointAccessible,
        reason: "GitHub token authenticated, but lacks required Contents Read/Write (push) permission on repository."
      };
    }
    if (!releasesEndpointAccessible) {
      return {
        status: "FAIL",
        pass: false,
        configured: true,
        owner: config.owner,
        repo: config.repo,
        repoAccessible: true,
        visibility,
        contentsRead,
        contentsWrite,
        releasesEndpointAccessible: false,
        reason: `GitHub Releases endpoint check failed (HTTP ${releasesRes.status}).`
      };
    }
    return {
      status: "PASS",
      pass: true,
      configured: true,
      owner: config.owner,
      repo: config.repo,
      repoAccessible: true,
      visibility,
      contentsRead: true,
      contentsWrite: true,
      releasesEndpointAccessible: true,
      reason: `GitHub API access, repository ${expectedFullName}, and Contents Read/Write permissions verified.`
    };
  } catch (err) {
    return {
      status: "FAIL",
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
        err instanceof Error ? err.message : "GitHub connection test failed.",
        config.token
      )
    };
  }
}

// server/apkParser.ts
import zlib from "zlib";
var OFFICIAL_ZOYA_PACKAGE = "com.riyajul.zoya";
function formatBytes2(bytes) {
  if (bytes === 0) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + " " + sizes[i];
}
function formatAndroidSdk(sdkVersion, isMin = true) {
  if (!sdkVersion || isNaN(sdkVersion) || sdkVersion <= 0) {
    return isMin ? "Not specified in APK" : "Not specified";
  }
  const sdkMap = {
    21: "Android 5.0",
    22: "Android 5.1",
    23: "Android 6.0",
    24: "Android 7.0",
    25: "Android 7.1",
    26: "Android 8.0",
    27: "Android 8.1",
    28: "Android 9.0",
    29: "Android 10.0",
    30: "Android 11.0",
    31: "Android 12.0",
    32: "Android 12L",
    33: "Android 13.0",
    34: "Android 14.0",
    35: "Android 15.0"
  };
  const base = sdkMap[sdkVersion] || "Android";
  return isMin ? `${base} (API ${sdkVersion})+` : `${base} (API ${sdkVersion})`;
}
function extractAndroidManifestBytes(zipBuffer) {
  if (zipBuffer.length < 22 || zipBuffer[0] !== 80 || zipBuffer[1] !== 75 || zipBuffer[2] !== 3 || zipBuffer[3] !== 4) {
    throw new Error("Invalid APK file: File is not a valid ZIP/APK archive.");
  }
  const maxCommentLength = 65535;
  const searchStart = Math.max(0, zipBuffer.length - 22 - maxCommentLength);
  let eocdOffset = -1;
  for (let i = zipBuffer.length - 22; i >= searchStart; i--) {
    if (zipBuffer.readUInt32LE(i) === 101010256) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset !== -1) {
    const cdSize = zipBuffer.readUInt32LE(eocdOffset + 12);
    const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);
    if (cdOffset + cdSize <= zipBuffer.length) {
      let ptr = cdOffset;
      const cdEnd = cdOffset + cdSize;
      while (ptr + 46 <= cdEnd) {
        const sig = zipBuffer.readUInt32LE(ptr);
        if (sig !== 33639237) break;
        const compressionMethod = zipBuffer.readUInt16LE(ptr + 10);
        const compressedSize = zipBuffer.readUInt32LE(ptr + 20);
        const fileNameLen = zipBuffer.readUInt16LE(ptr + 28);
        const extraLen = zipBuffer.readUInt16LE(ptr + 30);
        const commentLen = zipBuffer.readUInt16LE(ptr + 32);
        const localHeaderOffset = zipBuffer.readUInt32LE(ptr + 42);
        const nameStart = ptr + 46;
        if (nameStart + fileNameLen > zipBuffer.length) break;
        const entryName = zipBuffer.subarray(nameStart, nameStart + fileNameLen).toString("utf8");
        if (entryName === "AndroidManifest.xml") {
          if (localHeaderOffset + 30 > zipBuffer.length) {
            throw new Error("Corrupted APK: Invalid local header offset for AndroidManifest.xml.");
          }
          const localSig = zipBuffer.readUInt32LE(localHeaderOffset);
          if (localSig !== 67324752) {
            throw new Error("Corrupted APK: Invalid local file header signature for AndroidManifest.xml.");
          }
          const localNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
          const localExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
          const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
          const dataEnd = dataStart + compressedSize;
          if (dataEnd > zipBuffer.length) {
            throw new Error("Corrupted APK: AndroidManifest.xml data extends beyond file boundary.");
          }
          const rawSlice = zipBuffer.subarray(dataStart, dataEnd);
          if (compressionMethod === 0) {
            return rawSlice;
          }
          if (compressionMethod === 8) {
            return zlib.inflateRawSync(rawSlice);
          }
          throw new Error(`Unsupported ZIP compression method (${compressionMethod}) for AndroidManifest.xml.`);
        }
        ptr = nameStart + fileNameLen + extraLen + commentLen;
      }
    }
  }
  let offset = 0;
  while (offset + 30 <= zipBuffer.length) {
    const sig = zipBuffer.readUInt32LE(offset);
    if (sig !== 67324752) break;
    const compressionMethod = zipBuffer.readUInt16LE(offset + 8);
    const compressedSize = zipBuffer.readUInt32LE(offset + 18);
    const fileNameLen = zipBuffer.readUInt16LE(offset + 26);
    const extraLen = zipBuffer.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    if (nameStart + fileNameLen > zipBuffer.length) break;
    const entryName = zipBuffer.subarray(nameStart, nameStart + fileNameLen).toString("utf8");
    const dataStart = nameStart + fileNameLen + extraLen;
    const dataEnd = dataStart + compressedSize;
    if (entryName === "AndroidManifest.xml") {
      if (dataEnd > zipBuffer.length || compressedSize === 0) {
        throw new Error("Invalid APK: Cannot read AndroidManifest.xml payload.");
      }
      const rawSlice = zipBuffer.subarray(dataStart, dataEnd);
      if (compressionMethod === 0) return rawSlice;
      if (compressionMethod === 8) return zlib.inflateRawSync(rawSlice);
      throw new Error(`Unsupported compression method (${compressionMethod}) for AndroidManifest.xml.`);
    }
    if (compressedSize === 0) break;
    offset = dataEnd;
  }
  throw new Error("Invalid APK file: AndroidManifest.xml was not found inside the archive.");
}
function parseBinaryAndroidManifest(axml) {
  if (axml.length < 8) {
    throw new Error("Invalid AndroidManifest.xml: File is too small.");
  }
  const xmlChunkType = axml.readUInt16LE(0);
  const xmlHeaderSize = axml.readUInt16LE(2);
  if (xmlChunkType !== 3) {
    throw new Error("Invalid AndroidManifest.xml: Not in compiled Android Binary XML (AXML) format.");
  }
  let strings = [];
  let resourceIds = [];
  let packageName = "";
  let versionName = "";
  let versionCode = 0;
  let versionCodeMajor = 0;
  let minSdkVersion = null;
  let targetSdkVersion = null;
  let offset = xmlHeaderSize;
  while (offset + 8 <= axml.length) {
    const chunkType = axml.readUInt16LE(offset);
    const headerSize = axml.readUInt16LE(offset + 2);
    const chunkSize = axml.readUInt32LE(offset + 4);
    if (chunkSize < 8 || offset + chunkSize > axml.length) {
      break;
    }
    if (chunkType === 1) {
      const stringCount = axml.readUInt32LE(offset + 8);
      const flags = axml.readUInt32LE(offset + 16);
      const stringsStart = axml.readUInt32LE(offset + 20);
      const isUtf8 = (flags & 256) !== 0;
      const offsetsBase = offset + headerSize;
      const poolDataBase = offset + stringsStart;
      strings = new Array(stringCount);
      for (let i = 0; i < stringCount; i++) {
        if (offsetsBase + (i + 1) * 4 > offset + chunkSize) {
          strings[i] = "";
          continue;
        }
        const strOffset = poolDataBase + axml.readUInt32LE(offsetsBase + i * 4);
        if (strOffset >= offset + chunkSize) {
          strings[i] = "";
          continue;
        }
        if (isUtf8) {
          let p = strOffset;
          const u16Len = axml[p++];
          if ((u16Len & 128) !== 0) p++;
          let u8Len = axml[p++];
          if ((u8Len & 128) !== 0) {
            u8Len = (u8Len & 127) << 8 | axml[p++];
          }
          strings[i] = axml.subarray(p, Math.min(p + u8Len, offset + chunkSize)).toString("utf8");
        } else {
          let p = strOffset;
          let u16Len = axml.readUInt16LE(p);
          p += 2;
          if ((u16Len & 32768) !== 0) {
            u16Len = (u16Len & 32767) << 16 | axml.readUInt16LE(p);
            p += 2;
          }
          const byteLen = u16Len * 2;
          strings[i] = axml.subarray(p, Math.min(p + byteLen, offset + chunkSize)).toString("utf16le");
        }
      }
    } else if (chunkType === 384) {
      const count = Math.floor((chunkSize - headerSize) / 4);
      resourceIds = new Array(count);
      for (let i = 0; i < count; i++) {
        resourceIds[i] = axml.readUInt32LE(offset + headerSize + i * 4);
      }
    } else if (chunkType === 258) {
      const nameIdx = axml.readInt32LE(offset + 20);
      const attrStart = axml.readUInt16LE(offset + 24);
      const attrSize = axml.readUInt16LE(offset + 26) || 20;
      const attrCount = axml.readUInt16LE(offset + 28);
      const elemName = nameIdx >= 0 && nameIdx < strings.length ? strings[nameIdx] : "";
      const attrsBase = offset + 16 + attrStart;
      for (let i = 0; i < attrCount; i++) {
        const aOff = attrsBase + i * attrSize;
        if (aOff + 20 > offset + chunkSize) break;
        const attrNameIdx = axml.readInt32LE(aOff + 4);
        const rawValueIdx = axml.readInt32LE(aOff + 8);
        const dataType = axml[aOff + 15];
        const dataValue = axml.readInt32LE(aOff + 16);
        const attrName = attrNameIdx >= 0 && attrNameIdx < strings.length ? strings[attrNameIdx] : "";
        const resId = attrNameIdx >= 0 && attrNameIdx < resourceIds.length ? resourceIds[attrNameIdx] : 0;
        let strVal = "";
        if (rawValueIdx >= 0 && rawValueIdx < strings.length) {
          strVal = strings[rawValueIdx];
        } else if (dataType === 3 && dataValue >= 0 && dataValue < strings.length) {
          strVal = strings[dataValue];
        } else {
          strVal = String(dataValue);
        }
        const intVal = dataType === 16 || dataType === 17 ? dataValue : parseInt(strVal, 10);
        if (elemName === "manifest") {
          if (attrName === "package" && strVal) {
            packageName = strVal.trim();
          } else if (attrName === "versionCode" || resId === 16843291) {
            if (!isNaN(intVal)) versionCode = intVal;
          } else if (attrName === "versionCodeMajor" || resId === 16844150) {
            if (!isNaN(intVal)) versionCodeMajor = intVal;
          } else if (attrName === "versionName" || resId === 16843292) {
            if (strVal) versionName = strVal.trim();
          }
        } else if (elemName === "uses-sdk") {
          if (attrName === "minSdkVersion" || resId === 16843276) {
            if (!isNaN(intVal) && intVal > 0) minSdkVersion = intVal;
          } else if (attrName === "targetSdkVersion" || resId === 16843376) {
            if (!isNaN(intVal) && intVal > 0) targetSdkVersion = intVal;
          }
        }
      }
    }
    offset += chunkSize;
  }
  const finalVersionCode = versionCodeMajor > 0 ? versionCodeMajor * 4294967296 + (versionCode >>> 0) : versionCode;
  return {
    packageName,
    versionName,
    versionCode: finalVersionCode,
    minSdkVersion,
    targetSdkVersion
  };
}
function parseApkBuffer(apkBuffer) {
  if (!apkBuffer || apkBuffer.length < 64) {
    throw new Error("Invalid APK file: File is empty or too small to be an Android APK.");
  }
  const manifestBytes = extractAndroidManifestBytes(apkBuffer);
  const parsed = parseBinaryAndroidManifest(manifestBytes);
  if (!parsed.packageName) {
    throw new Error("Invalid APK file: Could not extract Android package name from AndroidManifest.xml.");
  }
  if (!parsed.versionName) {
    throw new Error("Invalid APK file: Could not extract versionName from AndroidManifest.xml.");
  }
  if (!parsed.versionCode || parsed.versionCode <= 0 || !Number.isInteger(parsed.versionCode)) {
    throw new Error("Invalid APK file: Could not extract a valid integer versionCode from AndroidManifest.xml.");
  }
  const fileSize = apkBuffer.length;
  return {
    packageName: parsed.packageName,
    versionName: parsed.versionName,
    versionCode: parsed.versionCode,
    minSdkVersion: parsed.minSdkVersion,
    targetSdkVersion: parsed.targetSdkVersion,
    minAndroidVersion: formatAndroidSdk(parsed.minSdkVersion, true),
    targetAndroidVersion: parsed.targetSdkVersion ? formatAndroidSdk(parsed.targetSdkVersion, false) : null,
    fileSize,
    fileSizeFormatted: formatBytes2(fileSize)
  };
}

// server/auth.ts
import crypto2 from "crypto";
var AdminAuthConfigurationError = class extends Error {
  constructor(message) {
    super(message);
    this.status = 500;
    this.code = "ADMIN_AUTH_NOT_CONFIGURED";
    this.name = "AdminAuthConfigurationError";
  }
};
function getAdminPin() {
  const envPin = process.env.ZOYA_ADMIN_PIN;
  const cleanPin = envPin !== void 0 && envPin !== null ? String(envPin).trim() : "";
  if (!cleanPin) {
    throw new AdminAuthConfigurationError(
      "Admin authentication is not configured on the server: ZOYA_ADMIN_PIN environment variable is required."
    );
  }
  return cleanPin;
}
function getJwtSecret() {
  const envSecret = process.env.ADMIN_JWT_SECRET;
  const cleanSecret = envSecret !== void 0 && envSecret !== null ? String(envSecret).trim() : "";
  if (!cleanSecret || Buffer.byteLength(cleanSecret, "utf-8") < 16 || cleanSecret.startsWith("CHANGE_ME")) {
    throw new AdminAuthConfigurationError(
      "Admin JWT signing is not configured on the server: ADMIN_JWT_SECRET environment variable (minimum 16 bytes, 32+ recommended) is required."
    );
  }
  return cleanSecret;
}
function createToken(user) {
  const jwtSecret = getJwtSecret();
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      email: user.email,
      role: user.role,
      name: user.name,
      iat: Math.floor(Date.now() / 1e3),
      exp: Math.floor(Date.now() / 1e3) + 60 * 60 * 2
      // 2-hour session expiration
    })
  ).toString("base64url");
  const signature = crypto2.createHmac("sha256", jwtSecret).update(`${header}.${payload}`).digest("base64url");
  return `${header}.${payload}.${signature}`;
}
function verifyToken(token) {
  if (!token) return null;
  const jwtSecret = getJwtSecret();
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const [header, payload, signature] = parts;
    const expectedSignature = crypto2.createHmac("sha256", jwtSecret).update(`${header}.${payload}`).digest("base64url");
    const sigBuf = Buffer.from(signature, "utf-8");
    const expectedBuf = Buffer.from(expectedSignature, "utf-8");
    if (sigBuf.length !== expectedBuf.length || !crypto2.timingSafeEqual(sigBuf, expectedBuf)) {
      return null;
    }
    const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf-8"));
    if (!decoded.exp || decoded.exp < Math.floor(Date.now() / 1e3)) {
      return null;
    }
    if (decoded.role !== "admin") {
      return null;
    }
    return {
      email: decoded.email || "admin@zoya.ai",
      role: "admin",
      name: decoded.name || "Administrator"
    };
  } catch (err) {
    if (err instanceof AdminAuthConfigurationError) {
      throw err;
    }
    return null;
  }
}
function authenticateAdminPin(pin) {
  if (pin === void 0 || pin === null) return null;
  const targetPin = getAdminPin();
  const cleanPin = String(pin).trim();
  if (!cleanPin) return null;
  const cleanBuf = Buffer.from(cleanPin, "utf-8");
  const targetBuf = Buffer.from(targetPin, "utf-8");
  if (cleanBuf.length === targetBuf.length && crypto2.timingSafeEqual(cleanBuf, targetBuf)) {
    return {
      email: "admin@zoya.ai",
      role: "admin",
      name: "Riyajul (Administrator)"
    };
  }
  return null;
}
function authenticateAdmin(email, password) {
  const pinMatch = authenticateAdminPin(password);
  if (pinMatch) {
    return pinMatch;
  }
  const targetPassword = (process.env.ADMIN_PASSWORD || "").trim();
  if (!targetPassword || !password) {
    return null;
  }
  const passBuf = Buffer.from(password, "utf-8");
  const targetBuf = Buffer.from(targetPassword, "utf-8");
  if (passBuf.length === targetBuf.length && crypto2.timingSafeEqual(passBuf, targetBuf)) {
    return {
      email: email?.trim().toLowerCase() || "riyajulansari113b@gmail.com",
      role: "admin",
      name: "Riyajul (Administrator)"
    };
  }
  return null;
}
function extractAuthTokenDetails(reqHeaders) {
  if (!reqHeaders) return { token: null, source: null };
  let bearerCandidate = null;
  const authHeader = reqHeaders["authorization"] || reqHeaders["Authorization"];
  if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
    const bearer = authHeader.substring(7).trim();
    if (bearer && bearer !== "cookie-session") {
      bearerCandidate = bearer;
      if (verifyToken(bearerCandidate)) {
        return { token: bearerCandidate, source: "bearer" };
      }
    }
  }
  let cookieCandidate = null;
  const rawCookie = reqHeaders["cookie"] || reqHeaders["Cookie"];
  const cookieHeaders = Array.isArray(rawCookie) ? rawCookie : typeof rawCookie === "string" ? [rawCookie] : [];
  for (const cookieHeader of cookieHeaders) {
    const cookies = cookieHeader.split(";").map((c) => c.trim());
    for (const c of cookies) {
      if (c.startsWith("zoya_admin_token=")) {
        const val = c.substring("zoya_admin_token=".length).trim();
        if (val && val !== "cookie-session") {
          cookieCandidate = val;
          if (verifyToken(cookieCandidate)) {
            return { token: cookieCandidate, source: "cookie" };
          }
        }
      }
    }
  }
  if (bearerCandidate) {
    return { token: bearerCandidate, source: "bearer" };
  }
  if (cookieCandidate) {
    return { token: cookieCandidate, source: "cookie" };
  }
  return { token: null, source: null };
}
function extractAuthToken(reqHeaders) {
  return extractAuthTokenDetails(reqHeaders).token;
}

// server/fcm.ts
import crypto3 from "crypto";
var DEFAULT_FCM_TOPIC = "zoya_releases";
var DEFAULT_PRODUCTION_SITE_URL = "https://zoyalive.vercel.app";
var FCM_DEVICES_COUNT_CACHE_TTL_MS = 6e4;
var cachedAccessToken = null;
var fcmDevicesCountCache = null;
function clearFcmDevicesCountCache() {
  fcmDevicesCountCache = null;
}
function getPublicSiteOrigin() {
  const envUrl = (process.env.PUBLIC_SITE_URL || DEFAULT_PRODUCTION_SITE_URL).trim();
  if (envUrl.startsWith("http://") || envUrl.startsWith("https://")) {
    return envUrl.replace(/\/+$/, "");
  }
  return DEFAULT_PRODUCTION_SITE_URL;
}
function getFcmTopic() {
  const custom = (process.env.FCM_RELEASE_TOPIC || "").trim();
  return custom || DEFAULT_FCM_TOPIC;
}
function getServiceAccountCredentials() {
  return getServerServiceAccountCredentials(TARGET_FIREBASE_PROJECT_ID);
}
async function getFcmAccessToken(creds) {
  const nowSec = Math.floor(Date.now() / 1e3);
  if (cachedAccessToken && cachedAccessToken.expiresAt - 300 > nowSec) {
    return cachedAccessToken.token;
  }
  const header = Buffer.from(
    JSON.stringify({ alg: "RS256", typ: "JWT" })
  ).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      iss: creds.clientEmail,
      sub: creds.clientEmail,
      aud: "https://oauth2.googleapis.com/token",
      scope: "https://www.googleapis.com/auth/firebase.messaging",
      iat: nowSec,
      exp: nowSec + 3600
    })
  ).toString("base64url");
  const unsignedJwt = `${header}.${payload}`;
  const signer = crypto3.createSign("RSA-SHA256");
  signer.update(unsignedJwt);
  signer.end();
  const signature = signer.sign(creds.privateKey, "base64url");
  const assertion = `${unsignedJwt}.${signature}`;
  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion
    }).toString()
  });
  const tokenText = await tokenRes.text();
  let tokenData = {};
  try {
    tokenData = tokenText ? JSON.parse(tokenText) : {};
  } catch {
    throw new Error(`Invalid OAuth2 token response (${tokenRes.status})`);
  }
  if (!tokenRes.ok || !tokenData.access_token) {
    throw new Error(
      tokenData.error_description || tokenData.error || `Failed to obtain FCM OAuth2 access token (${tokenRes.status})`
    );
  }
  cachedAccessToken = {
    token: String(tokenData.access_token),
    expiresAt: nowSec + (Number(tokenData.expires_in) || 3600)
  };
  return cachedAccessToken.token;
}
function buildReleaseNotificationContent(release) {
  const siteOrigin = getPublicSiteOrigin();
  const relativeDownload = release.downloadUrl.startsWith("/") ? release.downloadUrl : `/${release.downloadUrl}`;
  const fullDownloadUrl = release.downloadUrl.startsWith("http") ? release.downloadUrl : `${siteOrigin}${relativeDownload}`;
  const title = "Zoya Update Available";
  const body = `Zoya ${release.versionName} is now available and ready to install.`;
  const data = {
    type: "apk_release",
    action: "OPEN_APP_UPDATE",
    releaseId: String(release.id),
    versionName: String(release.versionName),
    versionCode: String(release.versionCode),
    applicationId: String(release.applicationId || "com.riyajul.zoya"),
    downloadUrl: fullDownloadUrl,
    manifestUrl: `${siteOrigin}/api/releases/manifest`,
    sha256: String(release.sha256 || ""),
    fileSize: String(release.fileSize || 0),
    fileSizeFormatted: String(release.fileSizeFormatted || ""),
    minAndroidVersion: String(release.minAndroidVersion || "Android 8.0 (API 26)+"),
    releaseDate: String(release.releaseDate || ""),
    releaseNotes: String(release.releaseNotes || ""),
    publishedAt: String(release.publishedAt || (/* @__PURE__ */ new Date()).toISOString())
  };
  return { title, body, data };
}
async function sendFcmV1Request(projectId, accessToken, target, title, body, data, notificationTag, options) {
  const endpoint = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`;
  const collapseKey = options?.collapseKey || "zoya_release_update";
  const clickAction = options?.clickAction || "OPEN_APP_UPDATE";
  const fcmPayload = {
    message: {
      ...target,
      notification: {
        title,
        body
      },
      data,
      android: {
        priority: "HIGH",
        collapse_key: collapseKey,
        ttl: "604800s",
        notification: {
          title,
          body,
          channel_id: "zoya_updates",
          tag: notificationTag,
          click_action: clickAction,
          default_sound: true,
          default_vibrate_timings: true
        }
      }
    }
  };
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(fcmPayload)
  });
  const rawText = await res.text();
  let parsed = {};
  try {
    parsed = rawText ? JSON.parse(rawText) : {};
  } catch {
  }
  if (res.ok && parsed.name) {
    return { ok: true, messageId: String(parsed.name) };
  }
  const errorCode = parsed?.error?.details?.[0]?.errorCode || parsed?.error?.status || String(res.status);
  const errorMessage = parsed?.error?.message || `FCM HTTP v1 error (${res.status})`;
  return { ok: false, errorCode, errorMessage };
}
async function registerFcmDeviceToken(params) {
  const cleanToken = String(params.token || "").trim();
  if (!cleanToken || cleanToken.length < 20) {
    throw new Error("A valid FCM registration token is required.");
  }
  const deviceId = crypto3.createHash("sha256").update(cleanToken).digest("hex").substring(0, 40);
  const now = (/* @__PURE__ */ new Date()).toISOString();
  await serverSetDocumentById(
    "fcm_devices",
    deviceId,
    {
      token: cleanToken,
      platform: String(params.platform || "android"),
      applicationId: String(params.applicationId || "com.riyajul.zoya"),
      appVersion: String(params.appVersion || ""),
      versionCode: Number(params.versionCode) || 0,
      updatedAt: now,
      createdAt: now
    },
    { merge: true }
  );
  clearFcmDevicesCountCache();
  return { deviceId };
}
async function getFcmStatus() {
  const creds = getServiceAccountCredentials();
  const projectId = creds?.projectId || process.env.FIREBASE_PROJECT_ID || TARGET_FIREBASE_PROJECT_ID;
  const topic = getFcmTopic();
  let registeredDevicesCount = 0;
  if (fcmDevicesCountCache && Date.now() - fcmDevicesCountCache.cachedAt < FCM_DEVICES_COUNT_CACHE_TTL_MS) {
    registeredDevicesCount = fcmDevicesCountCache.count;
  } else {
    try {
      registeredDevicesCount = await serverCountCollectionDocs("fcm_devices");
      fcmDevicesCountCache = {
        count: registeredDevicesCount,
        cachedAt: Date.now()
      };
    } catch {
    }
  }
  return {
    configured: Boolean(creds),
    projectId,
    topic,
    registeredDevicesCount
  };
}
async function sendReleasePushNotification(release) {
  const topic = getFcmTopic();
  const idempotencyKey = `${release.id}_v${release.versionCode}`;
  const { title, body, data } = buildReleaseNotificationContent(release);
  const creds = getServiceAccountCredentials();
  const projectId = creds?.projectId || process.env.FIREBASE_PROJECT_ID || TARGET_FIREBASE_PROJECT_ID;
  if (!release.isPublished || !release.id || !release.versionName || release.versionCode <= 0) {
    return {
      sent: false,
      skipped: true,
      configured: Boolean(creds),
      idempotencyKey,
      topic,
      projectId,
      reason: "Release is not published or has incomplete version metadata.",
      title,
      body,
      data
    };
  }
  const binaryValid = await resolveReleaseBinaryVerified(release);
  if (!binaryValid) {
    return {
      sent: false,
      skipped: true,
      configured: Boolean(creds),
      idempotencyKey,
      topic,
      projectId,
      reason: "APK binary is missing or invalid in persistent storage.",
      title,
      body,
      data
    };
  }
  try {
    const existingSnap = await serverGetDocumentById("fcm_notifications", idempotencyKey);
    if (existingSnap.exists && existingSnap.data) {
      const existingData = existingSnap.data;
      if (existingData.status === "sent") {
        return {
          sent: false,
          alreadySent: true,
          configured: Boolean(creds),
          idempotencyKey,
          topic,
          projectId,
          messageId: existingData.messageId,
          sentAt: existingData.sentAt,
          reason: "Push notification was already sent for this published release.",
          title,
          body,
          data
        };
      }
    }
  } catch (err) {
    console.warn("FCM idempotency check warning:", err);
  }
  if (release.notificationSentAt && release.notificationMessageId) {
    return {
      sent: false,
      alreadySent: true,
      configured: Boolean(creds),
      idempotencyKey,
      topic,
      projectId,
      messageId: release.notificationMessageId,
      sentAt: release.notificationSentAt,
      reason: "Push notification was already recorded on this release document.",
      title,
      body,
      data
    };
  }
  if (!creds) {
    return {
      sent: false,
      skipped: true,
      configured: false,
      idempotencyKey,
      topic,
      projectId,
      reason: "FCM service account credentials (FIREBASE_SERVICE_ACCOUNT_JSON or FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY) are not configured on the server.",
      title,
      body,
      data
    };
  }
  try {
    const accessToken = await getFcmAccessToken(creds);
    const notificationTag = `zoya_release_${release.id}_v${release.versionCode}`;
    const topicResult = await sendFcmV1Request(
      creds.projectId,
      accessToken,
      { topic },
      title,
      body,
      data,
      notificationTag
    );
    let devicesTargeted = 0;
    let devicesSucceeded = 0;
    try {
      const deviceDocs = await serverGetCollectionDocs("fcm_devices");
      devicesTargeted = deviceDocs.length;
      const staleDeviceIds = [];
      const tokenPromises = deviceDocs.map(async (deviceDoc) => {
        const devData = deviceDoc.data;
        const devToken = String(devData?.token || "").trim();
        if (!devToken) return;
        const res = await sendFcmV1Request(
          creds.projectId,
          accessToken,
          { token: devToken },
          title,
          body,
          data,
          notificationTag
        );
        if (res.ok) {
          devicesSucceeded += 1;
        } else if (res.errorCode === "UNREGISTERED" || res.errorCode === "NOT_FOUND") {
          staleDeviceIds.push(deviceDoc.id);
        }
      });
      await Promise.allSettled(tokenPromises);
      if (staleDeviceIds.length > 0) {
        await Promise.allSettled(
          staleDeviceIds.map((id) => serverDeleteDocumentById("fcm_devices", id))
        );
        clearFcmDevicesCountCache();
      }
    } catch (devErr) {
      console.warn("FCM registered devices broadcast notice:", devErr);
    }
    if (!topicResult.ok && devicesSucceeded === 0) {
      return {
        sent: false,
        configured: true,
        idempotencyKey,
        topic,
        projectId: creds.projectId,
        devicesTargeted,
        devicesSucceeded,
        reason: topicResult.errorMessage || "FCM dispatch failed.",
        title,
        body,
        data
      };
    }
    const sentAt = (/* @__PURE__ */ new Date()).toISOString();
    const messageId = topicResult.messageId || `devices:${devicesSucceeded}`;
    try {
      await serverSetDocumentById("fcm_notifications", idempotencyKey, {
        idempotencyKey,
        releaseId: release.id,
        versionName: release.versionName,
        versionCode: release.versionCode,
        status: "sent",
        messageId,
        topic,
        devicesNotified: devicesSucceeded,
        sentAt
      });
    } catch (err) {
      console.warn("Could not save FCM idempotency record:", err);
    }
    return {
      sent: true,
      configured: true,
      idempotencyKey,
      topic,
      projectId: creds.projectId,
      messageId,
      devicesTargeted,
      devicesSucceeded,
      sentAt,
      title,
      body,
      data
    };
  } catch (err) {
    console.error("FCM sendReleasePushNotification error:", err instanceof Error ? err.message : "Unknown error");
    return {
      sent: false,
      configured: true,
      idempotencyKey,
      topic,
      projectId: creds.projectId,
      reason: err instanceof Error ? err.message : "Failed to send FCM push notification.",
      title,
      body,
      data
    };
  }
}
var MAX_MANUAL_TITLE_LENGTH = 60;
var MAX_MANUAL_MESSAGE_LENGTH = 200;
var MANUAL_DEDUP_WINDOW_MS = 60 * 1e3;
var inFlightManualKeys = /* @__PURE__ */ new Set();
var recentManualSends = /* @__PURE__ */ new Map();
function sanitizeNotificationText(raw, allowNewlines = false) {
  if (typeof raw !== "string") return "";
  const withoutControls = allowNewlines ? raw.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "") : raw.replace(/[\x00-\x1F\x7F]/g, " ");
  return withoutControls.replace(/\r\n/g, "\n").trim();
}
function validateAndSanitizeManualNotification(input) {
  if (!input || typeof input !== "object") {
    return { valid: false, error: "Invalid request payload." };
  }
  if (typeof input.title !== "string") {
    return { valid: false, error: "Notification title is required and must be a string." };
  }
  if (typeof input.message !== "string") {
    return { valid: false, error: "Notification message is required and must be a string." };
  }
  const title = sanitizeNotificationText(input.title, false);
  const message = sanitizeNotificationText(input.message, true);
  const requestId = typeof input.requestId === "string" && input.requestId.trim().length > 0 ? sanitizeNotificationText(input.requestId, false).slice(0, 80) : void 0;
  if (!title) {
    return { valid: false, error: "Notification title cannot be empty." };
  }
  if (title.length > MAX_MANUAL_TITLE_LENGTH) {
    return {
      valid: false,
      error: `Notification title cannot exceed ${MAX_MANUAL_TITLE_LENGTH} characters (received ${title.length}).`
    };
  }
  if (!message) {
    return { valid: false, error: "Notification message cannot be empty." };
  }
  if (message.length > MAX_MANUAL_MESSAGE_LENGTH) {
    return {
      valid: false,
      error: `Notification message cannot exceed ${MAX_MANUAL_MESSAGE_LENGTH} characters (received ${message.length}).`
    };
  }
  return { valid: true, title, message, requestId };
}
async function sendManualPushNotification(params) {
  const validation = validateAndSanitizeManualNotification(params);
  const topic = getFcmTopic();
  const creds = getServiceAccountCredentials();
  const projectId = creds?.projectId || process.env.FIREBASE_PROJECT_ID || TARGET_FIREBASE_PROJECT_ID;
  if (!validation.valid) {
    return {
      sent: false,
      configured: Boolean(creds),
      idempotencyKey: "",
      topic,
      projectId,
      reason: validation.error,
      title: String(params?.title || ""),
      body: String(params?.message || ""),
      data: {}
    };
  }
  const { title, message, requestId } = validation;
  const contentHash = crypto3.createHash("sha256").update(`${title}
${message}`).digest("hex").substring(0, 32);
  const idempotencyKey = requestId ? `manual_req_${crypto3.createHash("sha256").update(requestId).digest("hex").substring(0, 32)}` : `manual_msg_${contentHash}`;
  const contentDedupKey = `manual_msg_${contentHash}`;
  const nowMs = Date.now();
  const sentAtIso = new Date(nowMs).toISOString();
  const data = {
    type: "manual_notification",
    action: "OPEN_ZOYA_APP",
    title,
    body: message,
    sentAt: sentAtIso
  };
  if (inFlightManualKeys.has(idempotencyKey) || inFlightManualKeys.has(contentDedupKey)) {
    return {
      sent: false,
      alreadySent: true,
      configured: Boolean(creds),
      idempotencyKey,
      topic,
      projectId,
      reason: "This notification is already being sent. Please wait.",
      title,
      body: message,
      data
    };
  }
  const recentByReq = recentManualSends.get(idempotencyKey);
  const recentByContent = recentManualSends.get(contentDedupKey);
  const activeRecent = recentByReq || (recentByContent && nowMs - recentByContent.timestampMs < MANUAL_DEDUP_WINDOW_MS ? recentByContent : null);
  if (activeRecent) {
    return {
      sent: false,
      alreadySent: true,
      configured: Boolean(creds),
      idempotencyKey,
      topic,
      projectId,
      messageId: activeRecent.messageId,
      sentAt: activeRecent.sentAt,
      reason: "Duplicate notification prevented: An identical notification was just sent less than a minute ago.",
      title,
      body: message,
      data
    };
  }
  try {
    const existingSnap = await serverGetDocumentById("fcm_notifications", contentDedupKey);
    if (existingSnap.exists && existingSnap.data) {
      const existingData = existingSnap.data;
      const prevSentMs = existingData?.sentAt ? Date.parse(String(existingData.sentAt)) : 0;
      if (existingData?.status === "sent" && (requestId && existingData.requestId === requestId || prevSentMs > 0 && nowMs - prevSentMs < MANUAL_DEDUP_WINDOW_MS)) {
        return {
          sent: false,
          alreadySent: true,
          configured: Boolean(creds),
          idempotencyKey,
          topic,
          projectId,
          messageId: existingData.messageId,
          sentAt: existingData.sentAt,
          reason: "Duplicate notification prevented: An identical notification was just sent recently.",
          title,
          body: message,
          data
        };
      }
    }
  } catch {
  }
  if (!creds) {
    return {
      sent: false,
      skipped: true,
      configured: false,
      idempotencyKey,
      topic,
      projectId,
      reason: "FCM service account credentials (FIREBASE_SERVICE_ACCOUNT_JSON or FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY) are not configured on the server.",
      title,
      body: message,
      data
    };
  }
  inFlightManualKeys.add(idempotencyKey);
  inFlightManualKeys.add(contentDedupKey);
  try {
    const accessToken = await getFcmAccessToken(creds);
    const notificationTag = `zoya_manual_${contentHash.substring(0, 12)}_${Math.floor(nowMs / 1e3)}`;
    const topicResult = await sendFcmV1Request(
      creds.projectId,
      accessToken,
      { topic },
      title,
      message,
      data,
      notificationTag,
      {
        collapseKey: "zoya_manual_notification",
        clickAction: "OPEN_ZOYA_APP"
      }
    );
    let devicesTargeted = 0;
    let devicesSucceeded = 0;
    try {
      const deviceDocs = await serverGetCollectionDocs("fcm_devices");
      devicesTargeted = deviceDocs.length;
      const staleDeviceIds = [];
      const tokenPromises = deviceDocs.map(async (deviceDoc) => {
        const devData = deviceDoc.data;
        const devToken = String(devData?.token || "").trim();
        if (!devToken) return;
        const res = await sendFcmV1Request(
          creds.projectId,
          accessToken,
          { token: devToken },
          title,
          message,
          data,
          notificationTag,
          {
            collapseKey: "zoya_manual_notification",
            clickAction: "OPEN_ZOYA_APP"
          }
        );
        if (res.ok) {
          devicesSucceeded += 1;
        } else if (res.errorCode === "UNREGISTERED" || res.errorCode === "NOT_FOUND") {
          staleDeviceIds.push(deviceDoc.id);
        }
      });
      await Promise.allSettled(tokenPromises);
      if (staleDeviceIds.length > 0) {
        await Promise.allSettled(
          staleDeviceIds.map((id) => serverDeleteDocumentById("fcm_devices", id))
        );
        clearFcmDevicesCountCache();
      }
    } catch {
    }
    if (!topicResult.ok && devicesSucceeded === 0) {
      console.error("FCM manual notification dispatch failed:", {
        topic,
        projectId: creds.projectId,
        errorCode: topicResult.errorCode || "UNKNOWN",
        errorMessage: topicResult.errorMessage || "FCM dispatch failed"
      });
      return {
        sent: false,
        configured: true,
        idempotencyKey,
        topic,
        projectId: creds.projectId,
        devicesTargeted,
        devicesSucceeded,
        reason: topicResult.errorMessage || "FCM HTTP v1 dispatch failed.",
        title,
        body: message,
        data
      };
    }
    const finalSentAt = (/* @__PURE__ */ new Date()).toISOString();
    const messageId = topicResult.messageId || `devices:${devicesSucceeded}`;
    recentManualSends.set(idempotencyKey, {
      sentAt: finalSentAt,
      timestampMs: Date.now(),
      messageId
    });
    recentManualSends.set(contentDedupKey, {
      sentAt: finalSentAt,
      timestampMs: Date.now(),
      messageId
    });
    try {
      await serverSetDocumentById("fcm_notifications", contentDedupKey, {
        idempotencyKey,
        requestId: requestId || null,
        type: "manual_notification",
        title,
        body: message,
        status: "sent",
        messageId,
        topic,
        devicesNotified: devicesSucceeded,
        sentAt: finalSentAt
      });
    } catch {
    }
    return {
      sent: true,
      configured: true,
      idempotencyKey,
      topic,
      projectId: creds.projectId,
      messageId,
      devicesTargeted,
      devicesSucceeded,
      sentAt: finalSentAt,
      title,
      body: message,
      data
    };
  } catch (err) {
    const safeErrorMsg = err instanceof Error ? err.message : "Failed to send manual FCM notification.";
    console.error("FCM sendManualPushNotification error:", {
      topic,
      projectId: creds.projectId,
      error: safeErrorMsg
    });
    return {
      sent: false,
      configured: true,
      idempotencyKey,
      topic,
      projectId: creds.projectId,
      reason: safeErrorMsg,
      title,
      body: message,
      data
    };
  } finally {
    inFlightManualKeys.delete(idempotencyKey);
    inFlightManualKeys.delete(contentDedupKey);
  }
}
var licenseFcmTestSender = null;
async function sendFcmV1DeviceDataMessage(projectId, accessToken, token, data, collapseKey) {
  const endpoint = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`;
  const fcmPayload = {
    message: {
      token,
      data,
      android: {
        priority: "HIGH",
        collapse_key: collapseKey,
        ttl: "604800s"
      }
    }
  };
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(fcmPayload)
  });
  const rawText = await res.text();
  let parsed = {};
  try {
    parsed = rawText ? JSON.parse(rawText) : {};
  } catch {
  }
  if (res.ok && parsed.name) {
    return { ok: true, messageId: String(parsed.name) };
  }
  const errorCode = parsed?.error?.details?.[0]?.errorCode || parsed?.error?.status || String(res.status);
  const errorMessage = parsed?.error?.message || `FCM HTTP v1 error (${res.status})`;
  return { ok: false, errorCode, errorMessage };
}
function isStaleFcmTokenError(errorCode, errorMessage) {
  const code = String(errorCode || "").toUpperCase();
  if (code === "UNREGISTERED" || code === "NOT_FOUND") {
    return true;
  }
  if (code === "INVALID_ARGUMENT") {
    const msg = String(errorMessage || "").toLowerCase();
    return msg.includes("registration token") || msg.includes("not a valid fcm");
  }
  return false;
}
async function removeStaleTokenFromFcmDevices(fcmToken) {
  try {
    const tokenDocId = crypto3.createHash("sha256").update(fcmToken).digest("hex").substring(0, 40);
    await serverDeleteDocumentById("fcm_devices", tokenDocId);
    clearFcmDevicesCountCache();
    return true;
  } catch {
    return false;
  }
}
async function sendLicenseDeviceFcmNotification(params) {
  const cleanToken = typeof params.fcmToken === "string" ? params.fcmToken.trim() : "";
  const cleanDeviceId = typeof params.deviceId === "string" ? params.deviceId.trim() : "";
  const eventType = params.eventType;
  const eventId = typeof params.eventId === "string" && params.eventId.trim().length > 0 ? params.eventId.trim() : `evt_${crypto3.randomUUID()}`;
  const creds = getServiceAccountCredentials();
  const configured = Boolean(creds || licenseFcmTestSender);
  if (!cleanToken) {
    return {
      attempted: false,
      acceptedByFcm: false,
      skipped: true,
      configured,
      eventType,
      eventId,
      reason: "No FCM registration token was registered for the bound device."
    };
  }
  if (!cleanDeviceId) {
    return {
      attempted: false,
      acceptedByFcm: false,
      skipped: true,
      configured,
      eventType,
      eventId,
      reason: "No bound deviceId was captured for this license event."
    };
  }
  const safeBindingVersion = typeof params.bindingVersion === "number" && Number.isInteger(params.bindingVersion) && params.bindingVersion >= 1 ? params.bindingVersion : 1;
  const isRevoked = eventType === "license_revoked";
  const title = isRevoked ? "Zoya License Revoked" : "Zoya License Unbound";
  const body = isRevoked ? "Your Zoya license has been revoked. Licensed features are now disabled on this device." : "Your Zoya license was unbound from this device. Activate a license key to continue using licensed features.";
  const action = isRevoked ? "SHOW_LICENSE_REVOKED" : "OPEN_LICENSE_ACTIVATION";
  const collapseKey = isRevoked ? "zoya_license_revoked" : "zoya_license_unbound";
  const data = {
    event: eventType,
    type: eventType,
    eventId,
    action,
    deviceId: cleanDeviceId,
    licenseId: String(params.licenseId || ""),
    maskedKey: String(params.maskedKey || ""),
    bindingVersion: String(safeBindingVersion),
    initiatedBy: params.initiatedBy === "user" ? "user" : "admin",
    timestamp: String(params.timestamp || (/* @__PURE__ */ new Date()).toISOString()),
    title,
    body
  };
  if (!configured) {
    return {
      attempted: false,
      acceptedByFcm: false,
      skipped: true,
      configured: false,
      eventType,
      eventId,
      reason: "FCM service account credentials are not configured on the server."
    };
  }
  try {
    let result;
    if (licenseFcmTestSender) {
      result = await licenseFcmTestSender({
        token: cleanToken,
        data,
        collapseKey,
        eventType
      });
    } else if (creds) {
      const accessToken = await getFcmAccessToken(creds);
      result = await sendFcmV1DeviceDataMessage(
        creds.projectId,
        accessToken,
        cleanToken,
        data,
        collapseKey
      );
    } else {
      return {
        attempted: false,
        acceptedByFcm: false,
        skipped: true,
        configured: false,
        eventType,
        eventId,
        reason: "FCM service account credentials are not configured on the server."
      };
    }
    if (result.ok) {
      return {
        attempted: true,
        acceptedByFcm: true,
        configured: true,
        eventType,
        eventId,
        messageId: result.messageId,
        reason: "FCM accepted the device-specific notification request."
      };
    }
    let staleTokenRemoved = false;
    if (isStaleFcmTokenError(result.errorCode, result.errorMessage)) {
      staleTokenRemoved = await removeStaleTokenFromFcmDevices(cleanToken);
    }
    console.warn("License device FCM dispatch not accepted:", {
      eventType,
      eventId,
      licenseId: params.licenseId,
      errorCode: result.errorCode || "UNKNOWN",
      staleTokenRemoved
    });
    return {
      attempted: true,
      acceptedByFcm: false,
      configured: true,
      eventType,
      eventId,
      staleTokenRemoved,
      errorCode: result.errorCode || "FCM_SEND_FAILED",
      reason: result.errorMessage || "FCM did not accept the notification request."
    };
  } catch (err) {
    const safeMsg = err instanceof Error ? err.message : "FCM dispatch failed.";
    console.warn("License device FCM dispatch error:", {
      eventType,
      eventId,
      licenseId: params.licenseId,
      error: safeMsg
    });
    return {
      attempted: true,
      acceptedByFcm: false,
      configured: true,
      eventType,
      eventId,
      errorCode: "FCM_TRANSPORT_ERROR",
      reason: safeMsg
    };
  }
}

// server/licenses.ts
import crypto5 from "crypto";

// server/entitlementSigning.ts
import crypto4 from "crypto";
var ENTITLEMENT_ISSUER = "https://zoyalive.vercel.app";
var ENTITLEMENT_AUDIENCE = "com.riyajul.zoya";
var ENTITLEMENT_ALGORITHM = "ES256";
var ENTITLEMENT_GRACE_TTL_SECONDS = 30 * 24 * 60 * 60;
var MAX_CLOCK_SKEW_SECONDS = 60;
var EntitlementSigningConfigurationError = class extends Error {
  constructor(message) {
    super(message);
    this.status = 503;
    this.code = "ENTITLEMENT_SIGNING_NOT_CONFIGURED";
    this.name = "EntitlementSigningConfigurationError";
  }
};
var cachedMaterial = null;
var BASE64URL_SEGMENT_REGEX = /^[A-Za-z0-9_-]+$/;
var KID_FORMAT_REGEX = /^[A-Za-z0-9._-]{1,64}$/;
function normalizePemFromEnv(raw) {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("CHANGE_ME")) {
    return "";
  }
  const unquoted = trimmed.startsWith('"') && trimmed.endsWith('"') || trimmed.startsWith("'") && trimmed.endsWith("'") ? trimmed.slice(1, -1).trim() : trimmed;
  if (unquoted.includes("-----BEGIN ")) {
    return unquoted.replace(/\\n/g, "\n").replace(/\r\n/g, "\n").trim();
  }
  try {
    const decoded = Buffer.from(unquoted, "base64").toString("utf-8").trim();
    if (decoded.includes("-----BEGIN ")) {
      return decoded.replace(/\\n/g, "\n").replace(/\r\n/g, "\n").trim();
    }
  } catch {
  }
  return "";
}
function computePublicJwkKid(jwk) {
  const canonical = JSON.stringify({
    crv: jwk.crv,
    kty: jwk.kty,
    x: jwk.x,
    y: jwk.y
  });
  const thumbprint = crypto4.createHash("sha256").update(canonical, "utf-8").digest("hex").slice(0, 16);
  return `zoya-es256-${thumbprint}`;
}
function toPublicEcJwk(publicKey, explicitKid) {
  const exported = publicKey.export({ format: "jwk" });
  if (!exported || exported.kty !== "EC" || exported.crv !== "P-256" || typeof exported.x !== "string" || typeof exported.y !== "string" || !exported.x || !exported.y) {
    throw new EntitlementSigningConfigurationError(
      "ENTITLEMENT_ES256_PRIVATE_KEY must be a valid EC P-256 (prime256v1) key."
    );
  }
  const cleanExplicitKid = typeof explicitKid === "string" ? explicitKid.trim() : "";
  if (cleanExplicitKid && !KID_FORMAT_REGEX.test(cleanExplicitKid)) {
    throw new EntitlementSigningConfigurationError(
      "ENTITLEMENT_ES256_KEY_ID must match ^[A-Za-z0-9._-]{1,64}$."
    );
  }
  const kid = cleanExplicitKid || computePublicJwkKid({
    kty: "EC",
    crv: "P-256",
    x: exported.x,
    y: exported.y
  });
  return {
    kid,
    kty: "EC",
    crv: "P-256",
    x: exported.x,
    y: exported.y
  };
}
function parseAdditionalPublicJwks(rawJson) {
  const trimmed = rawJson.trim();
  if (!trimmed) return [];
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new EntitlementSigningConfigurationError(
      "ENTITLEMENT_ES256_ADDITIONAL_PUBLIC_JWKS must be a valid JSON array of public EC P-256 JWKs."
    );
  }
  const list = Array.isArray(parsed) ? parsed : parsed && typeof parsed === "object" && Array.isArray(parsed.keys) ? parsed.keys : null;
  if (!list) {
    throw new EntitlementSigningConfigurationError(
      'ENTITLEMENT_ES256_ADDITIONAL_PUBLIC_JWKS must be a JSON array or {"keys":[...]} object.'
    );
  }
  const results = [];
  for (const item of list) {
    if (!item || typeof item !== "object") {
      throw new EntitlementSigningConfigurationError(
        "Each entry in ENTITLEMENT_ES256_ADDITIONAL_PUBLIC_JWKS must be a JWK object."
      );
    }
    const raw = item;
    if (typeof raw.kid !== "string" || !KID_FORMAT_REGEX.test(raw.kid.trim()) || raw.kty !== "EC" || raw.crv !== "P-256" || typeof raw.x !== "string" || typeof raw.y !== "string" || !BASE64URL_SEGMENT_REGEX.test(raw.x) || !BASE64URL_SEGMENT_REGEX.test(raw.y)) {
      throw new EntitlementSigningConfigurationError(
        'Each entry in ENTITLEMENT_ES256_ADDITIONAL_PUBLIC_JWKS must include valid public fields: kid, kty="EC", crv="P-256", x, y.'
      );
    }
    const sanitizedJwk = {
      kid: raw.kid.trim(),
      kty: "EC",
      crv: "P-256",
      x: raw.x,
      y: raw.y
    };
    try {
      const publicKey = crypto4.createPublicKey({
        key: {
          kty: sanitizedJwk.kty,
          crv: sanitizedJwk.crv,
          x: sanitizedJwk.x,
          y: sanitizedJwk.y
        },
        format: "jwk"
      });
      results.push({ publicKey, jwk: sanitizedJwk });
    } catch {
      throw new EntitlementSigningConfigurationError(
        `Invalid EC P-256 public JWK for kid "${sanitizedJwk.kid}" in ENTITLEMENT_ES256_ADDITIONAL_PUBLIC_JWKS.`
      );
    }
  }
  return results;
}
function loadSigningMaterial() {
  const rawPrivateKey = String(process.env.ENTITLEMENT_ES256_PRIVATE_KEY || "");
  const rawKeyId = String(process.env.ENTITLEMENT_ES256_KEY_ID || "");
  const rawAdditional = String(process.env.ENTITLEMENT_ES256_ADDITIONAL_PUBLIC_JWKS || "");
  const cacheKey = `${rawPrivateKey}\0${rawKeyId}\0${rawAdditional}`;
  if (cachedMaterial && cachedMaterial.cacheKey === cacheKey) {
    return cachedMaterial;
  }
  const pem = normalizePemFromEnv(rawPrivateKey);
  if (!pem) {
    throw new EntitlementSigningConfigurationError(
      "Offline entitlement signing is not configured on the server: ENTITLEMENT_ES256_PRIVATE_KEY (EC P-256 PEM private key) is required."
    );
  }
  let privateKey;
  let activePublicKey;
  try {
    privateKey = crypto4.createPrivateKey({ key: pem, format: "pem" });
    if (privateKey.type !== "private" || privateKey.asymmetricKeyType !== "ec") {
      throw new Error("Not an EC private key");
    }
    activePublicKey = crypto4.createPublicKey(privateKey);
  } catch {
    throw new EntitlementSigningConfigurationError(
      "ENTITLEMENT_ES256_PRIVATE_KEY is invalid. Expected a PEM-encoded EC P-256 (prime256v1) private key."
    );
  }
  const activePublicJwk = toPublicEcJwk(activePublicKey, rawKeyId);
  const publicKeysByKid = /* @__PURE__ */ new Map();
  const publicJwks = [];
  publicKeysByKid.set(activePublicJwk.kid, {
    publicKey: activePublicKey,
    jwk: activePublicJwk
  });
  publicJwks.push(activePublicJwk);
  const additional = parseAdditionalPublicJwks(rawAdditional);
  for (const entry of additional) {
    if (!publicKeysByKid.has(entry.jwk.kid)) {
      publicKeysByKid.set(entry.jwk.kid, entry);
      publicJwks.push(entry.jwk);
    }
  }
  cachedMaterial = {
    cacheKey,
    activeKid: activePublicJwk.kid,
    privateKey,
    activePublicKey,
    activePublicJwk,
    publicKeysByKid,
    publicJwks
  };
  return cachedMaterial;
}
function assertEntitlementSigningConfigured() {
  loadSigningMaterial();
}
function getEntitlementPublicJwks() {
  const material = loadSigningMaterial();
  return {
    keys: material.publicJwks.map((k) => ({
      kid: k.kid,
      kty: "EC",
      crv: "P-256",
      x: k.x,
      y: k.y
    }))
  };
}
function signEs256EntitlementToken(input, nowSecOverride) {
  const material = loadSigningMaterial();
  const licenseId = typeof input.licenseId === "string" ? input.licenseId.trim() : "";
  const deviceId = typeof input.deviceId === "string" ? input.deviceId.trim() : "";
  const maskedKey = typeof input.maskedKey === "string" ? input.maskedKey.trim() : "";
  const keyHash = typeof input.keyHash === "string" ? input.keyHash.trim() : "";
  const activatedAt = typeof input.activatedAt === "string" && input.activatedAt.trim() ? input.activatedAt.trim() : (/* @__PURE__ */ new Date()).toISOString();
  if (input.status && input.status !== "active") {
    throw new Error("Entitlement tokens may only be signed for active licenses.");
  }
  if (!licenseId || !deviceId || !maskedKey || !keyHash) {
    throw new Error("Cannot sign entitlement token without licenseId, deviceId, maskedKey, and keyHash.");
  }
  if (typeof input.bindingVersion !== "number" || !Number.isInteger(input.bindingVersion) || input.bindingVersion < 1) {
    throw new Error("Cannot sign entitlement token without a valid positive integer bindingVersion.");
  }
  const nowSec = typeof nowSecOverride === "number" && Number.isInteger(nowSecOverride) && nowSecOverride > 0 ? nowSecOverride : Math.floor(Date.now() / 1e3);
  const expSec = nowSec + ENTITLEMENT_GRACE_TTL_SECONDS;
  const protectedHeader = {
    alg: ENTITLEMENT_ALGORITHM,
    typ: "JWT",
    kid: material.activeKid
  };
  const claims = {
    iss: ENTITLEMENT_ISSUER,
    aud: ENTITLEMENT_AUDIENCE,
    licenseId,
    bindingVersion: input.bindingVersion,
    status: "active",
    deviceId,
    maskedKey,
    kh: keyHash,
    act: activatedAt,
    iat: nowSec,
    exp: expSec
  };
  const headerB64 = Buffer.from(JSON.stringify(protectedHeader), "utf-8").toString("base64url");
  const payloadB64 = Buffer.from(JSON.stringify(claims), "utf-8").toString("base64url");
  const signingInput = `${headerB64}.${payloadB64}`;
  const signatureBuf = crypto4.sign("sha256", Buffer.from(signingInput, "utf-8"), {
    key: material.privateKey,
    dsaEncoding: "ieee-p1363"
  });
  if (signatureBuf.length !== 64) {
    throw new Error("Unexpected ES256 signature length.");
  }
  return `${signingInput}.${signatureBuf.toString("base64url")}`;
}
function verifyEs256EntitlementToken(token, options = {}) {
  if (!token || typeof token !== "string") {
    return { valid: false, reason: "Entitlement token missing or invalid." };
  }
  const trimmed = token.trim();
  const parts = trimmed.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2] || !BASE64URL_SEGMENT_REGEX.test(parts[0]) || !BASE64URL_SEGMENT_REGEX.test(parts[1]) || !BASE64URL_SEGMENT_REGEX.test(parts[2])) {
    return { valid: false, reason: "Entitlement token malformed." };
  }
  const [headerB64, payloadB64, signatureB64] = parts;
  let headerObj;
  try {
    const parsedHeader = JSON.parse(Buffer.from(headerB64, "base64url").toString("utf-8"));
    if (!parsedHeader || typeof parsedHeader !== "object" || Array.isArray(parsedHeader)) {
      return { valid: false, reason: "Entitlement token header invalid." };
    }
    headerObj = parsedHeader;
  } catch {
    return { valid: false, reason: "Entitlement token header parse error." };
  }
  if (headerObj.alg !== ENTITLEMENT_ALGORITHM) {
    return {
      valid: false,
      reason: `Unsupported entitlement token algorithm "${String(headerObj.alg || "")}". Only ES256 is accepted.`
    };
  }
  if (headerObj.typ !== "JWT") {
    return { valid: false, reason: "Entitlement token typ header must be JWT." };
  }
  const kid = typeof headerObj.kid === "string" ? headerObj.kid.trim() : "";
  if (!kid || !KID_FORMAT_REGEX.test(kid)) {
    return { valid: false, reason: "Entitlement token header missing valid kid." };
  }
  let material;
  try {
    material = loadSigningMaterial();
  } catch (err) {
    return {
      valid: false,
      reason: err instanceof Error ? err.message : "Entitlement verification keys are not configured."
    };
  }
  const keyEntry = material.publicKeysByKid.get(kid);
  if (!keyEntry) {
    return { valid: false, reason: `Entitlement token key ID (kid="${kid}") is unknown.` };
  }
  const signatureBuf = Buffer.from(signatureB64, "base64url");
  if (signatureBuf.length !== 64) {
    return { valid: false, reason: "Entitlement token ES256 signature length invalid." };
  }
  const signingInput = `${headerB64}.${payloadB64}`;
  const signatureValid = crypto4.verify(
    "sha256",
    Buffer.from(signingInput, "utf-8"),
    {
      key: keyEntry.publicKey,
      dsaEncoding: "ieee-p1363"
    },
    signatureBuf
  );
  if (!signatureValid) {
    return { valid: false, reason: "Entitlement token ES256 signature mismatch or untrusted." };
  }
  let rawPayload;
  try {
    const parsedPayload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf-8"));
    if (!parsedPayload || typeof parsedPayload !== "object" || Array.isArray(parsedPayload)) {
      return { valid: false, reason: "Entitlement token payload invalid." };
    }
    rawPayload = parsedPayload;
  } catch {
    return { valid: false, reason: "Entitlement token payload parse error." };
  }
  if (rawPayload.iss !== ENTITLEMENT_ISSUER) {
    return { valid: false, reason: "Entitlement token issuer (iss) mismatch." };
  }
  if (rawPayload.aud !== ENTITLEMENT_AUDIENCE) {
    return { valid: false, reason: "Entitlement token audience (aud) mismatch." };
  }
  if (rawPayload.status !== "active") {
    return { valid: false, reason: "Entitlement token status is not active." };
  }
  const licenseId = typeof rawPayload.licenseId === "string" ? rawPayload.licenseId.trim() : "";
  if (!licenseId) {
    return { valid: false, reason: "Entitlement token missing licenseId." };
  }
  const deviceId = typeof rawPayload.deviceId === "string" ? rawPayload.deviceId.trim() : "";
  if (!deviceId) {
    return { valid: false, reason: "Entitlement token missing deviceId." };
  }
  const maskedKey = typeof rawPayload.maskedKey === "string" ? rawPayload.maskedKey.trim() : "";
  if (!maskedKey) {
    return { valid: false, reason: "Entitlement token missing maskedKey." };
  }
  const bindingVersion = rawPayload.bindingVersion;
  if (typeof bindingVersion !== "number" || !Number.isInteger(bindingVersion) || bindingVersion < 1) {
    return { valid: false, reason: "Entitlement token has invalid bindingVersion." };
  }
  const iat = rawPayload.iat;
  const exp = rawPayload.exp;
  if (typeof iat !== "number" || !Number.isInteger(iat) || iat <= 0 || typeof exp !== "number" || !Number.isInteger(exp) || exp <= iat) {
    return { valid: false, reason: "Entitlement token has invalid iat/exp timestamps." };
  }
  const nowSec = typeof options.nowSec === "number" && Number.isFinite(options.nowSec) ? Math.floor(options.nowSec) : Math.floor(Date.now() / 1e3);
  if (iat > nowSec + MAX_CLOCK_SKEW_SECONDS) {
    return { valid: false, reason: "Entitlement token issued-at (iat) is in the future." };
  }
  if (exp <= nowSec) {
    return { valid: false, reason: "Entitlement token grace period expired." };
  }
  const kh = typeof rawPayload.kh === "string" ? rawPayload.kh.trim() : "";
  if (options.expectedKeyHash) {
    if (!kh || kh !== options.expectedKeyHash) {
      return { valid: false, reason: "Entitlement token key mismatch." };
    }
  }
  if (options.expectedDeviceId && deviceId !== options.expectedDeviceId) {
    return { valid: false, reason: "Entitlement token was issued to a different Android device." };
  }
  if (options.expectedLicenseId && licenseId !== options.expectedLicenseId) {
    return { valid: false, reason: "Entitlement token licenseId mismatch." };
  }
  if (options.expectedBindingVersion !== void 0 && options.expectedBindingVersion !== null) {
    if (typeof options.expectedBindingVersion !== "number" || !Number.isInteger(options.expectedBindingVersion) || options.expectedBindingVersion < 1 || bindingVersion !== options.expectedBindingVersion) {
      return {
        valid: false,
        reason: "Entitlement token belongs to a superseded license binding version."
      };
    }
  }
  const act = typeof rawPayload.act === "string" && rawPayload.act.trim() ? rawPayload.act.trim() : new Date(iat * 1e3).toISOString();
  return {
    valid: true,
    header: {
      alg: "ES256",
      typ: "JWT",
      kid
    },
    payload: {
      iss: ENTITLEMENT_ISSUER,
      aud: ENTITLEMENT_AUDIENCE,
      licenseId,
      bindingVersion,
      status: "active",
      deviceId,
      maskedKey,
      kh,
      act,
      iat,
      exp
    }
  };
}

// server/licenses.ts
var LicenseStorageError = class extends Error {
  constructor(message, cause) {
    super(message);
    this.cause = cause;
    this.status = 503;
    this.code = "STORAGE_UNAVAILABLE";
    this.name = "LicenseStorageError";
  }
};
var simulatedStorageFailureForTesting = false;
var useInMemoryStoreForTesting = false;
var inMemoryTestStore = /* @__PURE__ */ new Map();
function assertStorageAvailable() {
  if (simulatedStorageFailureForTesting) {
    throw new LicenseStorageError(
      "Persistent license storage (Cloud Firestore) is currently unavailable."
    );
  }
}
var LICENSE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
var LICENSE_KEY_REGEX = /^ZOYA-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/;
var USER_UNBIND_COOLDOWN_MS = 24 * 60 * 60 * 1e3;
var licenseOperationChain = Promise.resolve();
function withLicenseLock(fn) {
  const next = licenseOperationChain.then(fn, fn);
  licenseOperationChain = next.then(
    () => void 0,
    () => void 0
  );
  return next;
}
function isValidDeviceId(id) {
  if (typeof id !== "string") return false;
  if (id !== id.trim()) return false;
  const trimmed = id.trim();
  if (trimmed.length < 8 || trimmed.length > 120) return false;
  const lower = trimmed.toLowerCase();
  if (lower === "unknown" || lower === "null" || lower === "undefined" || lower === "none" || lower === "12345678" || /^0+$/.test(lower)) {
    return false;
  }
  return /^[a-zA-Z0-9_\-.:]+$/.test(trimmed);
}
function isValidFcmRegistrationToken(token) {
  if (typeof token !== "string") return false;
  const trimmed = token.trim();
  if (trimmed !== token) return false;
  if (trimmed.length < 20 || trimmed.length > 4096) return false;
  if (/[\s\x00-\x1F\x7F]/.test(trimmed)) return false;
  return true;
}
function sanitizeLicenseForResponse(record) {
  const copy = { ...record };
  delete copy.deviceFcmToken;
  delete copy.deviceFcmTokenUpdatedAt;
  delete copy.licenseKey;
  delete copy.plaintextKey;
  delete copy.rawKey;
  return copy;
}
function validateClientDeviceInfo(deviceInfo) {
  if (!deviceInfo || typeof deviceInfo !== "object") {
    return {
      valid: false,
      error: "Device information is required to activate or validate a lifetime license on this phone."
    };
  }
  const raw = deviceInfo;
  const deviceId = typeof raw.deviceId === "string" ? raw.deviceId.trim() : "";
  const deviceModel = typeof raw.deviceModel === "string" ? raw.deviceModel.trim().slice(0, 120) : "";
  if (!isValidDeviceId(deviceId)) {
    return {
      valid: false,
      error: "A valid Android device identifier (minimum 8 alphanumeric characters) is required for device binding."
    };
  }
  const cleanModel = deviceModel.length >= 2 ? deviceModel : "Android Device";
  const androidVersion = typeof raw.androidVersion === "string" ? raw.androidVersion.trim().slice(0, 60) : null;
  const appVersion = typeof raw.appVersion === "string" ? raw.appVersion.trim().slice(0, 60) : null;
  return {
    valid: true,
    data: {
      deviceId,
      deviceModel: cleanModel,
      androidVersion,
      appVersion
    }
  };
}
function generateCryptographicLicenseKey() {
  const group = () => {
    let chars = "";
    for (let i = 0; i < 4; i++) {
      const idx = crypto5.randomInt(0, LICENSE_ALPHABET.length);
      chars += LICENSE_ALPHABET[idx];
    }
    return chars;
  };
  return `ZOYA-${group()}-${group()}-${group()}`;
}
function normalizeLicenseKey(rawKey) {
  if (typeof rawKey !== "string") return "";
  return rawKey.trim().toUpperCase();
}
function isValidLicenseKeyFormat(rawKey) {
  const normalized = normalizeLicenseKey(rawKey);
  return LICENSE_KEY_REGEX.test(normalized);
}
function hashLicenseKey(rawKey) {
  const normalized = normalizeLicenseKey(rawKey);
  return crypto5.createHash("sha256").update(`zoya_license_v1:${normalized}`).digest("hex");
}
function maskLicenseKey(rawKey) {
  const normalized = normalizeLicenseKey(rawKey);
  const parts = normalized.split("-");
  const lastFour = parts.length === 4 && parts[3].length === 4 ? parts[3] : normalized.slice(-4);
  return {
    maskedKey: `ZOYA-\u2022\u2022\u2022\u2022-\u2022\u2022\u2022\u2022-${lastFour}`,
    keyLastFour: lastFour
  };
}
var LicenseEncryptionConfigurationError = class extends Error {
  constructor(message = "LICENSE_KEY_ENCRYPTION_SECRET is not configured or shorter than 32 bytes. Server fails closed per security policy.") {
    super(message);
    this.status = 500;
    this.code = "ENCRYPTION_NOT_CONFIGURED";
    this.name = "LicenseEncryptionConfigurationError";
  }
};
function getLicenseEncryptionSecret() {
  const envSecret = process.env.LICENSE_KEY_ENCRYPTION_SECRET;
  if (!envSecret || typeof envSecret !== "string") {
    throw new LicenseEncryptionConfigurationError(
      "LICENSE_KEY_ENCRYPTION_SECRET is not configured. Server fails closed per security policy."
    );
  }
  const trimmed = envSecret.trim();
  if (Buffer.byteLength(trimmed, "utf-8") < 32) {
    throw new LicenseEncryptionConfigurationError(
      "LICENSE_KEY_ENCRYPTION_SECRET is too short (must be at least 32 cryptographically random bytes). Server fails closed per security policy."
    );
  }
  return trimmed;
}
function getLicenseKeyEncryptionBuffer() {
  const secret = getLicenseEncryptionSecret();
  return crypto5.createHash("sha256").update(`zoya_aes_256_gcm:${secret}`).digest();
}
function encryptLicenseKey(plaintextKey, licenseId) {
  if (!plaintextKey || typeof plaintextKey !== "string") {
    throw new Error("Cannot encrypt empty license key.");
  }
  const key = getLicenseKeyEncryptionBuffer();
  const iv = crypto5.randomBytes(12);
  const cipher = crypto5.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(`zoya_lic_aad:${licenseId}`, "utf-8"));
  let ciphertext = cipher.update(plaintextKey.trim(), "utf-8", "hex");
  ciphertext += cipher.final("hex");
  const authTag = cipher.getAuthTag().toString("hex");
  const ivHex = iv.toString("hex");
  return `${ivHex}:${authTag}:${ciphertext}`;
}
function decryptLicenseKey(encryptedPayload, licenseId) {
  if (!encryptedPayload || typeof encryptedPayload !== "string") {
    throw new Error("Encrypted license payload is required.");
  }
  const parts = encryptedPayload.split(":");
  if (parts.length !== 3) {
    throw new Error("Invalid encrypted license key payload format. Expected iv:authTag:ciphertext.");
  }
  const [ivHex, authTagHex, ciphertextHex] = parts;
  if (!ivHex || !authTagHex || !ciphertextHex) {
    throw new Error("Encrypted license key payload is missing required cryptographic components.");
  }
  if (!/^[0-9a-fA-F]{24}$/.test(ivHex)) {
    throw new Error("Invalid IV format for AES-256-GCM. Expected 12-byte (24-char) hex string.");
  }
  if (!/^[0-9a-fA-F]{32}$/.test(authTagHex)) {
    throw new Error("Invalid authentication tag format for AES-256-GCM. Expected 16-byte (32-char) hex string.");
  }
  if (!/^[0-9a-fA-F]+$/.test(ciphertextHex) || ciphertextHex.length % 2 !== 0) {
    throw new Error("Invalid ciphertext hex encoding for AES-256-GCM.");
  }
  const iv = Buffer.from(ivHex, "hex");
  const authTag = Buffer.from(authTagHex, "hex");
  const key = getLicenseKeyEncryptionBuffer();
  const decipher = crypto5.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(Buffer.from(`zoya_lic_aad:${licenseId}`, "utf-8"));
  decipher.setAuthTag(authTag);
  let decrypted = decipher.update(ciphertextHex, "hex", "utf-8");
  decrypted += decipher.final("utf-8");
  const normalized = normalizeLicenseKey(decrypted);
  if (!isValidLicenseKeyFormat(normalized)) {
    throw new Error("Decrypted license key does not match valid ZOYA-XXXX-XXXX-XXXX format.");
  }
  return normalized;
}
function sanitizeText(raw, maxLen = 200) {
  if (typeof raw !== "string") return "";
  return raw.replace(/[\x00-\x1F\x7F]/g, " ").trim().slice(0, maxLen);
}
var EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
function sanitizeRecordForStorage(record) {
  const copy = { ...record };
  delete copy.licenseKey;
  delete copy.plaintextKey;
  delete copy.rawKey;
  delete copy.paymentReference;
  delete copy.paymentVerified;
  delete copy.amount;
  delete copy.currency;
  delete copy.verifiedBy;
  delete copy.verifiedAt;
  delete copy.isComplimentary;
  delete copy.complimentaryReason;
  const cleaned = Object.fromEntries(
    Object.entries(copy).filter(([, v]) => v !== void 0)
  );
  return cleaned;
}
var CACHE_TTL_MS = 6e4;
var idToLicenseCache = /* @__PURE__ */ new Map();
var keyHashToLicenseCache = /* @__PURE__ */ new Map();
var allLicensesCache = null;
function cacheLicenseRecord(record) {
  const now = Date.now();
  idToLicenseCache.set(record.id, { data: record, cachedAt: now });
  if (record.keyHash) {
    keyHashToLicenseCache.set(record.keyHash, { data: record, cachedAt: now });
  }
}
function extractAuthoritativeLastUserUnboundAt(raw) {
  if (typeof raw.lastUserUnboundAt === "string" && raw.lastUserUnboundAt.trim()) {
    const trimmed = raw.lastUserUnboundAt.trim();
    if (Number.isFinite(Date.parse(trimmed))) {
      return trimmed;
    }
  }
  if (Array.isArray(raw.auditLog)) {
    let latestMs = -Infinity;
    let latestIso = null;
    for (const entry of raw.auditLog) {
      if (entry && typeof entry === "object" && entry.action === "device_unbound" && typeof entry.timestamp === "string" && entry.timestamp.trim()) {
        const trimmed = entry.timestamp.trim();
        const parsed = Date.parse(trimmed);
        if (Number.isFinite(parsed) && parsed > latestMs) {
          latestMs = parsed;
          latestIso = trimmed;
        }
      }
    }
    return latestIso;
  }
  return null;
}
function normalizeRecordOnRead(raw) {
  const statusRaw = String(raw.status || "").trim();
  let status = "unactivated";
  if (statusRaw === "active") {
    status = "active";
  } else if (statusRaw === "revoked") {
    status = "revoked";
  } else {
    status = "unactivated";
  }
  let linkedDevice = null;
  if (raw.linkedDevice && typeof raw.linkedDevice === "object" && raw.linkedDevice.deviceId) {
    linkedDevice = {
      deviceId: String(raw.linkedDevice.deviceId).trim(),
      deviceModel: String(raw.linkedDevice.deviceModel || "Android Device").trim(),
      androidVersion: raw.linkedDevice.androidVersion ? String(raw.linkedDevice.androidVersion).trim() : null,
      appVersion: raw.linkedDevice.appVersion ? String(raw.linkedDevice.appVersion).trim() : null,
      linkedAt: String(raw.linkedDevice.linkedAt || raw.activatedAt || raw.createdAt || (/* @__PURE__ */ new Date()).toISOString())
    };
  }
  const record = {
    id: String(raw.id || ""),
    keyHash: String(raw.keyHash || ""),
    maskedKey: String(raw.maskedKey || ""),
    keyLastFour: String(raw.keyLastFour || raw.maskedKey?.slice(-4) || ""),
    encryptedKey: raw.encryptedKey && typeof raw.encryptedKey === "string" ? raw.encryptedKey.trim() : null,
    customerName: String(raw.customerName || ""),
    customerEmail: String(raw.customerEmail || ""),
    userSub: raw.userSub && typeof raw.userSub === "string" ? raw.userSub.trim() : null,
    licenseType: "Lifetime",
    status,
    createdBy: raw.createdBy && typeof raw.createdBy === "object" ? { email: String(raw.createdBy.email || ""), name: String(raw.createdBy.name || "") } : { email: "admin@zoya.ai", name: "Administrator" },
    createdAt: String(raw.createdAt || (/* @__PURE__ */ new Date()).toISOString()),
    updatedAt: String(raw.updatedAt || (/* @__PURE__ */ new Date()).toISOString()),
    activatedAt: raw.activatedAt ? String(raw.activatedAt) : null,
    revokedAt: raw.revokedAt ? String(raw.revokedAt) : null,
    revokedBy: raw.revokedBy && typeof raw.revokedBy === "object" ? { email: String(raw.revokedBy.email || ""), name: String(raw.revokedBy.name || "") } : null,
    revokeReason: raw.revokeReason ? String(raw.revokeReason) : null,
    linkedDevice,
    lastSeenAt: raw.lastSeenAt ? String(raw.lastSeenAt) : null,
    validationCount: Number(raw.validationCount) || (status === "active" ? 1 : 0),
    bindingVersion: typeof raw.bindingVersion === "number" && Number.isInteger(raw.bindingVersion) && raw.bindingVersion >= 1 ? raw.bindingVersion : Math.max(
      1,
      (typeof raw.unbindCount === "number" && Number.isInteger(raw.unbindCount) && raw.unbindCount >= 0 ? raw.unbindCount : 0) + 1
    ),
    lastUnboundAt: raw.lastUnboundAt ? String(raw.lastUnboundAt) : null,
    lastUserUnboundAt: extractAuthoritativeLastUserUnboundAt(raw),
    unbindCount: typeof raw.unbindCount === "number" && Number.isInteger(raw.unbindCount) && raw.unbindCount >= 0 ? raw.unbindCount : 0,
    lastUnboundDeviceId: raw.lastUnboundDeviceId && typeof raw.lastUnboundDeviceId === "string" ? raw.lastUnboundDeviceId.trim() : null,
    deviceFcmToken: raw.deviceFcmToken && typeof raw.deviceFcmToken === "string" ? raw.deviceFcmToken.trim() : null,
    deviceFcmTokenUpdatedAt: raw.deviceFcmTokenUpdatedAt && typeof raw.deviceFcmTokenUpdatedAt === "string" ? raw.deviceFcmTokenUpdatedAt.trim() : null,
    auditLog: Array.isArray(raw.auditLog) ? raw.auditLog : []
  };
  return sanitizeRecordForStorage(record);
}
function invalidateLicenseCaches(licenseId, keyHash) {
  if (licenseId) {
    idToLicenseCache.delete(licenseId);
  }
  if (keyHash) {
    keyHashToLicenseCache.delete(keyHash);
  }
  allLicensesCache = null;
}
function getUserUnbindCooldownStatus(record, nowMs = Date.now()) {
  if (!record.lastUserUnboundAt) {
    return { active: false, nextUnbindAvailableAt: null, remainingMs: 0 };
  }
  const parsedMs = Date.parse(record.lastUserUnboundAt);
  if (!Number.isFinite(parsedMs)) {
    return { active: false, nextUnbindAvailableAt: null, remainingMs: 0 };
  }
  const nextAvailableMs = parsedMs + USER_UNBIND_COOLDOWN_MS;
  if (nowMs < nextAvailableMs) {
    return {
      active: true,
      nextUnbindAvailableAt: new Date(nextAvailableMs).toISOString(),
      remainingMs: nextAvailableMs - nowMs
    };
  }
  return { active: false, nextUnbindAvailableAt: null, remainingMs: 0 };
}
async function getAllLicenses() {
  if (useInMemoryStoreForTesting) {
    assertStorageAvailable();
    const all = Array.from(inMemoryTestStore.values()).sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );
    return all;
  }
  assertStorageAvailable();
  try {
    const docs = await serverGetCollectionDocs("licenses");
    const all = [];
    for (const docSnap of docs) {
      const data = docSnap.data;
      if (data && data.id && data.keyHash) {
        const normalized = normalizeRecordOnRead(data);
        all.push(normalized);
        cacheLicenseRecord(normalized);
      }
    }
    all.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    allLicensesCache = { data: all, cachedAt: Date.now() };
    return all;
  } catch (err) {
    if (err instanceof LicenseStorageError) {
      throw err;
    }
    throw new LicenseStorageError(
      "Persistent license storage (Cloud Firestore) is unavailable. Could not retrieve licenses.",
      err
    );
  }
}
async function getLicenseById(id) {
  const cleanId = sanitizeText(id, 100);
  if (!cleanId) return null;
  if (useInMemoryStoreForTesting) {
    assertStorageAvailable();
    return inMemoryTestStore.get(cleanId) || null;
  }
  assertStorageAvailable();
  try {
    const snap = await serverGetDocumentById("licenses", cleanId);
    if (snap.exists && snap.data) {
      const normalized = normalizeRecordOnRead(snap.data);
      cacheLicenseRecord(normalized);
      return normalized;
    }
    return null;
  } catch (err) {
    if (err instanceof LicenseStorageError) {
      throw err;
    }
    throw new LicenseStorageError(
      "Persistent license storage (Cloud Firestore) is unavailable. Could not read license record.",
      err
    );
  }
}
async function getLicenseByKeyHash(keyHash, options) {
  if (!keyHash) return null;
  if (useInMemoryStoreForTesting) {
    assertStorageAvailable();
    for (const record of inMemoryTestStore.values()) {
      if (record.keyHash === keyHash) return record;
    }
    return null;
  }
  if (!options?.bypassCache) {
    const cached = keyHashToLicenseCache.get(keyHash);
    if (cached && Date.now() - cached.cachedAt < CACHE_TTL_MS) {
      return cached.data;
    }
  }
  assertStorageAvailable();
  try {
    const docs = await serverQueryDocumentsEq("licenses", "keyHash", keyHash, 1);
    if (docs.length > 0) {
      const normalized = normalizeRecordOnRead(docs[0].data);
      cacheLicenseRecord(normalized);
      return normalized;
    }
    return null;
  } catch (err) {
    if (err instanceof LicenseStorageError) {
      throw err;
    }
    throw new LicenseStorageError(
      "Persistent license storage (Cloud Firestore) is unavailable. Could not query license record by keyHash.",
      err
    );
  }
}
async function saveLicenseRecord(record) {
  assertStorageAvailable();
  const safeRecord = sanitizeRecordForStorage({
    ...record,
    updatedAt: record.updatedAt || (/* @__PURE__ */ new Date()).toISOString()
  });
  if (useInMemoryStoreForTesting) {
    inMemoryTestStore.set(safeRecord.id, safeRecord);
    cacheLicenseRecord(safeRecord);
    allLicensesCache = null;
    return safeRecord;
  }
  try {
    await serverSetDocumentById("licenses", safeRecord.id, safeRecord);
    cacheLicenseRecord(safeRecord);
    allLicensesCache = null;
    return safeRecord;
  } catch (err) {
    if (err instanceof LicenseStorageError) {
      throw err;
    }
    throw new LicenseStorageError(
      "Persistent license storage (Cloud Firestore) failed to save license record.",
      err
    );
  }
}
function computeLicenseStats(licenses) {
  let activated = 0;
  let unactivated = 0;
  let revoked = 0;
  for (const lic of licenses) {
    if (lic.status === "active") {
      activated += 1;
    } else if (lic.status === "revoked") {
      revoked += 1;
    } else {
      unactivated += 1;
    }
  }
  return {
    total: licenses.length,
    activated,
    unactivated,
    revoked
  };
}
async function createLifetimeLicense(input, admin, customKeyGenerator) {
  if (!admin || admin.role !== "admin") {
    return { success: false, status: 401, error: "Unauthorized administrator session." };
  }
  if (!input || typeof input !== "object") {
    return { success: false, status: 400, error: "Invalid license creation payload." };
  }
  const customerName = sanitizeText(input.customerName, 120);
  const customerEmail = sanitizeText(input.customerEmail, 160).toLowerCase();
  const licenseTypeRaw = input.licenseType !== void 0 && input.licenseType !== null ? sanitizeText(input.licenseType, 40) : "Lifetime";
  if (!customerName || customerName.length < 2) {
    return {
      success: false,
      status: 400,
      error: "Customer name is required (minimum 2 characters)."
    };
  }
  if (!customerEmail || !EMAIL_REGEX.test(customerEmail)) {
    return {
      success: false,
      status: 400,
      error: "A valid customer email address is required."
    };
  }
  if (licenseTypeRaw !== "Lifetime") {
    return {
      success: false,
      status: 400,
      error: "Only Lifetime licenses are supported."
    };
  }
  return withLicenseLock(async () => {
    try {
      const keyGen = customKeyGenerator || generateCryptographicLicenseKey;
      let rawKey = "";
      let keyHash = "";
      const MAX_ATTEMPTS = 10;
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        const candidate = normalizeLicenseKey(keyGen());
        if (!isValidLicenseKeyFormat(candidate)) {
          continue;
        }
        const candidateHash = hashLicenseKey(candidate);
        const existingRecord = await getLicenseByKeyHash(candidateHash, { bypassCache: true });
        if (!existingRecord) {
          rawKey = candidate;
          keyHash = candidateHash;
          break;
        }
      }
      if (!rawKey || !keyHash) {
        return {
          success: false,
          status: 500,
          error: "Failed to generate a unique cryptographic license key after multiple attempts."
        };
      }
      const { maskedKey, keyLastFour } = maskLicenseKey(rawKey);
      const nowIso = (/* @__PURE__ */ new Date()).toISOString();
      const licenseId = `lic_${Date.now()}_${crypto5.randomBytes(4).toString("hex")}`;
      const actorLabel = `${admin.name} <${admin.email}>`;
      const auditLog = [
        {
          id: `aud_${Date.now()}_${crypto5.randomBytes(3).toString("hex")}`,
          action: "created",
          timestamp: nowIso,
          actor: actorLabel,
          details: `Created Lifetime license (${maskedKey}) for ${customerName} (${customerEmail}) in Unactivated status.`
        }
      ];
      let encryptedKey = null;
      try {
        encryptedKey = encryptLicenseKey(rawKey, licenseId);
      } catch (encErr) {
        if (encErr instanceof LicenseEncryptionConfigurationError) {
          return {
            success: false,
            status: 500,
            error: "License creation failed: LICENSE_KEY_ENCRYPTION_SECRET is not configured on the server. Server fails closed per security policy."
          };
        }
        throw encErr;
      }
      const record = {
        id: licenseId,
        keyHash,
        maskedKey,
        keyLastFour,
        encryptedKey,
        customerName,
        customerEmail,
        licenseType: "Lifetime",
        status: "unactivated",
        createdBy: {
          email: admin.email,
          name: admin.name
        },
        createdAt: nowIso,
        updatedAt: nowIso,
        activatedAt: null,
        revokedAt: null,
        revokedBy: null,
        revokeReason: null,
        linkedDevice: null,
        lastSeenAt: null,
        validationCount: 0,
        bindingVersion: 1,
        lastUnboundAt: null,
        lastUserUnboundAt: null,
        unbindCount: 0,
        lastUnboundDeviceId: null,
        deviceFcmToken: null,
        deviceFcmTokenUpdatedAt: null,
        auditLog
      };
      const saved = await saveLicenseRecord(record);
      return {
        success: true,
        generatedKey: rawKey,
        license: saved
      };
    } catch (err) {
      if (err instanceof LicenseStorageError) {
        return {
          success: false,
          status: 503,
          error: err.message
        };
      }
      throw err;
    }
  });
}
async function revealLicenseKeyByAdmin(licenseId, admin) {
  if (!admin || admin.role !== "admin") {
    return {
      success: false,
      status: 401,
      code: "UNAUTHORIZED",
      error: "Unauthorized administrator session."
    };
  }
  const cleanId = sanitizeText(licenseId, 100);
  if (!cleanId) {
    return {
      success: false,
      status: 400,
      error: "License ID is required."
    };
  }
  try {
    const license = await getLicenseById(cleanId);
    if (!license) {
      return {
        success: false,
        status: 404,
        code: "LICENSE_NOT_FOUND",
        error: "License record not found."
      };
    }
    if (!license.encryptedKey) {
      return {
        success: false,
        status: 404,
        code: "KEY_NOT_RECOVERABLE",
        error: "This license key was generated prior to reversible encryption. Per security architecture, the original key cannot be recovered."
      };
    }
    try {
      const decryptedKey = decryptLicenseKey(license.encryptedKey, license.id);
      if (license.keyHash && hashLicenseKey(decryptedKey) !== license.keyHash) {
        return {
          success: false,
          status: 500,
          code: "DECRYPTION_FAILED",
          error: "License key decryption failed: decrypted key does not match stored license integrity hash."
        };
      }
      return {
        success: true,
        status: 200,
        licenseKey: decryptedKey
      };
    } catch (decErr) {
      if (decErr instanceof LicenseEncryptionConfigurationError) {
        return {
          success: false,
          status: 500,
          code: "CONFIGURATION_ERROR",
          error: decErr.message
        };
      }
      const rawReason = decErr instanceof Error ? decErr.message : "";
      const isAuthMismatch = rawReason.includes("unable to authenticate data") || rawReason.includes("Unsupported state");
      return {
        success: false,
        status: 500,
        code: "DECRYPTION_FAILED",
        error: isAuthMismatch ? "License key decryption failed: AES-256-GCM authentication tag verification failed. Ensure LICENSE_KEY_ENCRYPTION_SECRET matches the secret used when this license was encrypted." : "Failed to decrypt license key. Ciphertext may be corrupted, tampered, or encrypted with a different secret."
      };
    }
  } catch (err) {
    if (err instanceof LicenseStorageError) {
      return {
        success: false,
        status: 503,
        error: err.message
      };
    }
    throw err;
  }
}
function buildUnboundLicenseMutation(params) {
  const {
    current,
    nowIso,
    initiatedBy,
    actorLabel,
    auditAction,
    buildAuditDetails,
    userSubToPersist
  } = params;
  const prevDevice = current.linkedDevice;
  const capturedDeviceId = prevDevice.deviceId;
  const capturedFcmToken = current.deviceFcmToken || null;
  const capturedBindingVersion = current.bindingVersion >= 1 ? current.bindingVersion : 1;
  const eventId = `evt_${crypto5.randomUUID()}`;
  const prevDeviceLabel = `${prevDevice.deviceModel} (${prevDevice.deviceId})`;
  const nextBindingVersion = capturedBindingVersion + 1;
  const nextUnbindCount = (current.unbindCount || 0) + 1;
  const auditEntry = {
    id: `aud_${Date.now()}_${crypto5.randomBytes(3).toString("hex")}`,
    action: auditAction,
    timestamp: nowIso,
    actor: actorLabel,
    details: buildAuditDetails({ prevDeviceLabel, nextBindingVersion })
  };
  const updated = sanitizeRecordForStorage({
    ...current,
    ...userSubToPersist !== void 0 ? { userSub: userSubToPersist } : {},
    licenseType: "Lifetime",
    status: "unactivated",
    activatedAt: current.activatedAt,
    linkedDevice: null,
    bindingVersion: nextBindingVersion,
    lastUnboundAt: nowIso,
    ...initiatedBy === "user" ? { lastUserUnboundAt: nowIso } : {},
    unbindCount: nextUnbindCount,
    lastUnboundDeviceId: prevDevice.deviceId,
    deviceFcmToken: null,
    deviceFcmTokenUpdatedAt: null,
    updatedAt: nowIso,
    auditLog: [...current.auditLog || [], auditEntry]
  });
  return {
    updated,
    prevDeviceModel: prevDevice.deviceModel,
    capturedDeviceId,
    capturedFcmToken,
    capturedBindingVersion,
    eventId
  };
}
async function rebindLicenseDeviceByAdmin(licenseId, input, admin) {
  if (!admin || admin.role !== "admin") {
    return { success: false, status: 401, code: "UNAUTHORIZED", error: "Unauthorized administrator session." };
  }
  const cleanId = sanitizeText(licenseId, 100);
  if (!cleanId) {
    return { success: false, status: 400, error: "License ID is required." };
  }
  const reason = sanitizeText(input?.reason, 300);
  if (!reason || reason.length < 3) {
    return {
      success: false,
      status: 400,
      error: "Administrator authorization reason is required to unbind/rebind a device (minimum 3 characters)."
    };
  }
  return withLicenseLock(async () => {
    try {
      assertStorageAvailable();
      const txResult = await serverRunTransaction(async (tx) => {
        const snap = await tx.get("licenses", cleanId);
        if (!snap.exists || !snap.data) {
          return { type: "not_found" };
        }
        const current = normalizeRecordOnRead(snap.data);
        if (current.status === "revoked") {
          return { type: "revoked" };
        }
        if (current.status !== "active" || !current.linkedDevice || !current.linkedDevice.deviceId) {
          return { type: "not_bound" };
        }
        const nowIso = (/* @__PURE__ */ new Date()).toISOString();
        const actorLabel = `${admin.name} <${admin.email}>`;
        const mutation = buildUnboundLicenseMutation({
          current,
          nowIso,
          initiatedBy: "admin",
          actorLabel,
          auditAction: "device_rebound",
          buildAuditDetails: ({ prevDeviceLabel, nextBindingVersion }) => `Device unbound/rebound by ${admin.name} (binding v${nextBindingVersion}). Released from ${prevDeviceLabel}. Reason: ${reason}`
        });
        tx.set("licenses", current.id, mutation.updated);
        return {
          type: "success",
          record: mutation.updated,
          capturedDeviceId: mutation.capturedDeviceId,
          capturedFcmToken: mutation.capturedFcmToken,
          capturedBindingVersion: mutation.capturedBindingVersion,
          eventId: mutation.eventId
        };
      });
      if (txResult.type === "not_found") {
        return { success: false, status: 404, code: "LICENSE_NOT_FOUND", error: "License record not found." };
      }
      if (txResult.type === "revoked") {
        return { success: false, status: 400, code: "LICENSE_REVOKED", error: "Cannot unbind or rebind a revoked license." };
      }
      if (txResult.type === "not_bound") {
        return {
          success: false,
          status: 400,
          code: "LICENSE_NOT_BOUND",
          error: "This license does not currently have an active bound device to unbind."
        };
      }
      const saved = txResult.record;
      invalidateLicenseCaches(saved.id, saved.keyHash);
      let fcmNotification;
      try {
        fcmNotification = await sendLicenseDeviceFcmNotification({
          fcmToken: txResult.capturedFcmToken,
          deviceId: txResult.capturedDeviceId,
          eventId: txResult.eventId,
          eventType: "license_unbound",
          licenseId: saved.id,
          maskedKey: saved.maskedKey,
          bindingVersion: txResult.capturedBindingVersion,
          initiatedBy: "admin",
          timestamp: saved.lastUnboundAt || saved.updatedAt
        });
      } catch {
      }
      return {
        success: true,
        license: sanitizeLicenseForResponse(saved),
        fcmNotification
      };
    } catch (err) {
      if (err instanceof LicenseStorageError) {
        return { success: false, status: 503, code: "STORAGE_UNAVAILABLE", error: err.message };
      }
      throw new LicenseStorageError(
        "Persistent license storage (Cloud Firestore) failed while unbinding license device.",
        err
      );
    }
  });
}
async function revokeLicense(licenseId, input, admin) {
  if (!admin || admin.role !== "admin") {
    return { success: false, status: 401, error: "Unauthorized administrator session." };
  }
  const cleanId = sanitizeText(licenseId, 100);
  if (!cleanId) {
    return { success: false, status: 400, error: "License ID is required." };
  }
  return withLicenseLock(async () => {
    try {
      assertStorageAvailable();
      const txResult = await serverRunTransaction(async (tx) => {
        const snap = await tx.get("licenses", cleanId);
        if (!snap.exists || !snap.data) {
          return { type: "not_found" };
        }
        const current = normalizeRecordOnRead(snap.data);
        if (current.status === "revoked") {
          return { type: "already_revoked" };
        }
        const reason = sanitizeText(input?.reason, 300) || "Revoked by administrator";
        const nowIso = (/* @__PURE__ */ new Date()).toISOString();
        const actorLabel = `${admin.name} <${admin.email}>`;
        const hasActiveBoundDevice = Boolean(
          current.status === "active" && current.linkedDevice && current.linkedDevice.deviceId
        );
        const capturedDeviceId = hasActiveBoundDevice ? current.linkedDevice.deviceId : null;
        const capturedFcmToken = hasActiveBoundDevice ? current.deviceFcmToken || null : null;
        const capturedBindingVersion = current.bindingVersion >= 1 ? current.bindingVersion : 1;
        const nextBindingVersion = capturedBindingVersion + 1;
        const eventId = `evt_${crypto5.randomUUID()}`;
        const auditEntry = {
          id: `aud_${Date.now()}_${crypto5.randomBytes(3).toString("hex")}`,
          action: "revoked",
          timestamp: nowIso,
          actor: actorLabel,
          details: `License revoked by ${admin.name}. Reason: ${reason}`
        };
        const updated = sanitizeRecordForStorage({
          ...current,
          status: "revoked",
          bindingVersion: nextBindingVersion,
          revokedAt: nowIso,
          revokedBy: {
            email: admin.email,
            name: admin.name
          },
          revokeReason: reason,
          deviceFcmToken: null,
          deviceFcmTokenUpdatedAt: null,
          updatedAt: nowIso,
          auditLog: [...current.auditLog || [], auditEntry]
        });
        tx.set("licenses", current.id, updated);
        return {
          type: "success",
          record: updated,
          capturedDeviceId,
          capturedFcmToken,
          capturedBindingVersion,
          eventId
        };
      });
      if (txResult.type === "not_found") {
        return { success: false, status: 404, error: "License record not found." };
      }
      if (txResult.type === "already_revoked") {
        return {
          success: false,
          status: 400,
          error: "This license is already revoked."
        };
      }
      const saved = txResult.record;
      invalidateLicenseCaches(saved.id, saved.keyHash);
      let fcmNotification;
      try {
        fcmNotification = await sendLicenseDeviceFcmNotification({
          fcmToken: txResult.capturedFcmToken,
          deviceId: txResult.capturedDeviceId,
          eventId: txResult.eventId,
          eventType: "license_revoked",
          licenseId: saved.id,
          maskedKey: saved.maskedKey,
          bindingVersion: txResult.capturedBindingVersion,
          initiatedBy: "admin",
          timestamp: saved.revokedAt || saved.updatedAt
        });
      } catch {
      }
      return {
        success: true,
        license: sanitizeLicenseForResponse(saved),
        fcmNotification
      };
    } catch (err) {
      if (err instanceof LicenseStorageError) {
        return {
          success: false,
          status: 503,
          error: err.message
        };
      }
      throw new LicenseStorageError(
        "Persistent license storage (Cloud Firestore) failed while revoking license.",
        err
      );
    }
  });
}
function generateSignedEntitlementToken(payload) {
  const safeBindingVersion = typeof payload.bindingVersion === "number" && Number.isInteger(payload.bindingVersion) && payload.bindingVersion >= 1 ? payload.bindingVersion : 1;
  const deviceId = typeof payload.deviceId === "string" ? payload.deviceId.trim() : "";
  if (!deviceId) {
    throw new Error("Cannot sign entitlement token without a bound deviceId.");
  }
  return signEs256EntitlementToken({
    licenseId: payload.licenseId,
    keyHash: payload.keyHash,
    maskedKey: payload.maskedKey,
    activatedAt: payload.activatedAt,
    deviceId,
    bindingVersion: safeBindingVersion,
    status: "active"
  });
}
function verifySignedEntitlementToken(token, expectedKeyHash, expectedDeviceId, expectedBindingVersion, expectedLicenseId) {
  return verifyEs256EntitlementToken(token, {
    expectedKeyHash,
    expectedDeviceId,
    expectedBindingVersion,
    expectedLicenseId
  });
}
var VALIDATION_WRITE_THROTTLE_MS = 24 * 60 * 60 * 1e3;
async function validateLicenseForAndroid(payload) {
  if (!payload || typeof payload !== "object") {
    return {
      valid: false,
      status: "malformed",
      code: "MALFORMED_KEY",
      httpStatus: 400,
      error: "Request payload is required."
    };
  }
  const normalizedKey = normalizeLicenseKey(payload.licenseKey);
  if (!normalizedKey || !isValidLicenseKeyFormat(normalizedKey)) {
    return {
      valid: false,
      status: "malformed",
      code: "MALFORMED_KEY",
      httpStatus: 400,
      error: "License key format is invalid. Expected ZOYA-XXXX-XXXX-XXXX."
    };
  }
  const keyHash = hashLicenseKey(normalizedKey);
  const rawToken = typeof payload.entitlementToken === "string" ? payload.entitlementToken.trim() : "";
  const deviceValidation = validateClientDeviceInfo(payload.deviceInfo);
  if (!deviceValidation.valid || !deviceValidation.data) {
    return {
      valid: false,
      status: "malformed",
      code: "INVALID_DEVICE_INFO",
      httpStatus: 400,
      error: deviceValidation.error || "A valid Android device identifier is required."
    };
  }
  const clientDevice = deviceValidation.data;
  return withLicenseLock(async () => {
    try {
      const existing = await getLicenseByKeyHash(keyHash, { bypassCache: true });
      if (!existing) {
        return {
          valid: false,
          status: "not_found",
          code: "UNKNOWN_KEY",
          httpStatus: 404,
          error: "License key not found."
        };
      }
      if (existing.status === "revoked") {
        return {
          valid: false,
          status: "revoked",
          code: "LICENSE_REVOKED",
          httpStatus: 403,
          revokedAt: existing.revokedAt,
          error: "This lifetime license has been revoked and is no longer valid."
        };
      }
      assertEntitlementSigningConfigured();
      if (existing.linkedDevice && existing.linkedDevice.deviceId) {
        if (existing.linkedDevice.deviceId !== clientDevice.deviceId) {
          return {
            valid: false,
            status: "device_mismatch",
            code: "DEVICE_MISMATCH",
            httpStatus: 403,
            error: `This lifetime license is already bound to another phone (${existing.linkedDevice.deviceModel}). One-phone lifetime license policy is strictly enforced.`
          };
        }
        if (existing.status === "active") {
          const lastSeenMs = existing.lastSeenAt ? Date.parse(existing.lastSeenAt) : NaN;
          const withinWriteThrottle = Number.isFinite(lastSeenMs) && lastSeenMs > 0 && Date.now() - lastSeenMs < VALIDATION_WRITE_THROTTLE_MS;
          const deviceMetadataUnchanged = (!clientDevice.deviceModel || clientDevice.deviceModel === existing.linkedDevice.deviceModel) && (!clientDevice.androidVersion || clientDevice.androidVersion === existing.linkedDevice.androidVersion) && (!clientDevice.appVersion || clientDevice.appVersion === existing.linkedDevice.appVersion);
          if (withinWriteThrottle && deviceMetadataUnchanged) {
            const entitlementToken2 = generateSignedEntitlementToken({
              licenseId: existing.id,
              keyHash: existing.keyHash,
              maskedKey: existing.maskedKey,
              activatedAt: existing.activatedAt || existing.updatedAt || (/* @__PURE__ */ new Date()).toISOString(),
              deviceId: existing.linkedDevice.deviceId,
              bindingVersion: existing.bindingVersion
            });
            return {
              valid: true,
              status: "active",
              code: "LICENSE_VALID",
              httpStatus: 200,
              entitlementToken: entitlementToken2,
              license: buildSafeAndroidLicenseView(existing)
            };
          }
        }
      } else if (existing.lastUnboundDeviceId && existing.lastUnboundDeviceId === clientDevice.deviceId) {
        return {
          valid: false,
          status: "device_mismatch",
          code: "DEVICE_MISMATCH",
          httpStatus: 403,
          error: "This device was unbound from the license and cannot automatically reclaim it. Activate the license on your new Android device first."
        };
      }
      const txResult = await serverRunTransaction(async (tx) => {
        const snap = await tx.get("licenses", existing.id);
        if (!snap.exists || !snap.data) {
          throw new Error("License document missing during transaction.");
        }
        const current = normalizeRecordOnRead(snap.data);
        if (current.status === "revoked") {
          return {
            type: "revoked",
            revokedAt: current.revokedAt
          };
        }
        const nowIso = (/* @__PURE__ */ new Date()).toISOString();
        if (current.linkedDevice && current.linkedDevice.deviceId) {
          if (current.linkedDevice.deviceId !== clientDevice.deviceId) {
            return {
              type: "mismatch",
              boundModel: current.linkedDevice.deviceModel
            };
          }
          const updated2 = sanitizeRecordForStorage({
            ...current,
            status: "active",
            lastSeenAt: nowIso,
            validationCount: (current.validationCount || 0) + 1,
            linkedDevice: {
              ...current.linkedDevice,
              deviceModel: clientDevice.deviceModel || current.linkedDevice.deviceModel,
              androidVersion: clientDevice.androidVersion || current.linkedDevice.androidVersion,
              appVersion: clientDevice.appVersion || current.linkedDevice.appVersion
            },
            lastUnboundAt: current.lastUnboundAt ?? null,
            lastUserUnboundAt: current.lastUserUnboundAt ?? null,
            updatedAt: nowIso,
            auditLog: [...current.auditLog || []]
          });
          tx.set("licenses", current.id, updated2);
          return { type: "success", record: updated2, isFirstActivation: false };
        }
        if (current.lastUnboundDeviceId && current.lastUnboundDeviceId === clientDevice.deviceId) {
          return {
            type: "previous_device_unbound"
          };
        }
        const newLinkedDevice = {
          deviceId: clientDevice.deviceId,
          deviceModel: clientDevice.deviceModel,
          androidVersion: clientDevice.androidVersion,
          appVersion: clientDevice.appVersion,
          linkedAt: nowIso
        };
        const updatedAudit = [...current.auditLog || []];
        updatedAudit.push({
          id: `aud_${Date.now()}_${crypto5.randomBytes(3).toString("hex")}`,
          action: "activated",
          timestamp: nowIso,
          actor: "Zoya Android Phone",
          details: `Lifetime license activated and permanently bound to ${clientDevice.deviceModel} (${clientDevice.deviceId}).`
        });
        const updated = sanitizeRecordForStorage({
          ...current,
          status: "active",
          bindingVersion: current.bindingVersion >= 1 ? current.bindingVersion : 1,
          activatedAt: current.activatedAt || nowIso,
          lastSeenAt: nowIso,
          validationCount: 1,
          linkedDevice: newLinkedDevice,
          lastUnboundAt: current.lastUnboundAt ?? null,
          lastUserUnboundAt: current.lastUserUnboundAt ?? null,
          lastUnboundDeviceId: null,
          deviceFcmToken: null,
          deviceFcmTokenUpdatedAt: null,
          updatedAt: nowIso,
          auditLog: updatedAudit
        });
        tx.set("licenses", current.id, updated);
        return { type: "success", record: updated, isFirstActivation: true };
      });
      if (txResult.type === "revoked") {
        return {
          valid: false,
          status: "revoked",
          code: "LICENSE_REVOKED",
          httpStatus: 403,
          revokedAt: txResult.revokedAt,
          error: "This lifetime license has been revoked."
        };
      }
      if (txResult.type === "previous_device_unbound") {
        return {
          valid: false,
          status: "device_mismatch",
          code: "DEVICE_MISMATCH",
          httpStatus: 403,
          error: "This device was unbound from the license and cannot automatically reclaim it. Activate the license on your new Android device first."
        };
      }
      if (txResult.type === "mismatch") {
        return {
          valid: false,
          status: "device_mismatch",
          code: "DEVICE_MISMATCH",
          httpStatus: 403,
          error: `This lifetime license is already bound to another phone (${txResult.boundModel}). One-phone lifetime license policy is strictly enforced.`
        };
      }
      const saved = txResult.record;
      cacheLicenseRecord(saved);
      allLicensesCache = null;
      const entitlementToken = generateSignedEntitlementToken({
        licenseId: saved.id,
        keyHash: saved.keyHash,
        maskedKey: saved.maskedKey,
        activatedAt: saved.activatedAt || (/* @__PURE__ */ new Date()).toISOString(),
        deviceId: saved.linkedDevice?.deviceId || clientDevice.deviceId,
        bindingVersion: saved.bindingVersion
      });
      return {
        valid: true,
        status: "active",
        code: "LICENSE_VALID",
        httpStatus: 200,
        entitlementToken,
        license: buildSafeAndroidLicenseView(saved)
      };
    } catch (err) {
      if (err instanceof LicenseStorageError) {
        const tokenVerification = verifySignedEntitlementToken(rawToken, keyHash, clientDevice.deviceId);
        if (tokenVerification.valid && tokenVerification.payload) {
          const graceBindingVersion = tokenVerification.payload.bindingVersion;
          return {
            valid: true,
            status: "active",
            code: "LICENSE_VALID",
            httpStatus: 200,
            isOfflineGrace: true,
            entitlementToken: rawToken,
            error: "Server storage is temporarily unavailable. License validated via cryptographic offline grace token on bound device.",
            license: {
              id: tokenVerification.payload.licenseId,
              maskedKey: tokenVerification.payload.maskedKey || maskLicenseKey(normalizedKey).maskedKey,
              licenseType: "Lifetime",
              status: "active",
              customerName: "Lifetime Subscriber",
              activatedAt: tokenVerification.payload.act || (/* @__PURE__ */ new Date()).toISOString(),
              lastSeenAt: (/* @__PURE__ */ new Date()).toISOString(),
              bindingVersion: graceBindingVersion,
              linkedDevice: {
                deviceId: clientDevice.deviceId,
                deviceModel: clientDevice.deviceModel,
                linkedAt: tokenVerification.payload.act || (/* @__PURE__ */ new Date()).toISOString()
              }
            }
          };
        }
        if (tokenVerification.reason?.includes("different Android device")) {
          return {
            valid: false,
            status: "device_mismatch",
            code: "DEVICE_MISMATCH",
            httpStatus: 403,
            error: "Offline grace token was issued to a different Android device."
          };
        }
        return {
          valid: false,
          status: "storage_error",
          code: "STORAGE_UNAVAILABLE",
          httpStatus: 503,
          error: err.message
        };
      }
      throw err;
    }
  });
}
function buildSafeAndroidLicenseView(record) {
  return {
    id: record.id,
    maskedKey: record.maskedKey,
    licenseType: "Lifetime",
    status: "active",
    customerName: record.customerName,
    activatedAt: record.activatedAt || record.updatedAt || (/* @__PURE__ */ new Date()).toISOString(),
    lastSeenAt: record.lastSeenAt || record.activatedAt || (/* @__PURE__ */ new Date()).toISOString(),
    bindingVersion: typeof record.bindingVersion === "number" && Number.isInteger(record.bindingVersion) && record.bindingVersion >= 1 ? record.bindingVersion : 1,
    linkedDevice: record.linkedDevice
  };
}
async function activateLicenseForAndroid(payload) {
  if (!payload || typeof payload !== "object") {
    return {
      valid: false,
      status: "malformed",
      code: "MALFORMED_KEY",
      httpStatus: 400,
      error: "Request payload is required."
    };
  }
  const normalizedKey = normalizeLicenseKey(payload.licenseKey);
  if (!normalizedKey || !isValidLicenseKeyFormat(normalizedKey)) {
    return {
      valid: false,
      status: "malformed",
      code: "MALFORMED_KEY",
      httpStatus: 400,
      error: "License key format is invalid. Expected ZOYA-XXXX-XXXX-XXXX."
    };
  }
  const keyHash = hashLicenseKey(normalizedKey);
  const rawToken = typeof payload.entitlementToken === "string" ? payload.entitlementToken.trim() : "";
  const deviceValidation = validateClientDeviceInfo(payload.deviceInfo);
  if (!deviceValidation.valid || !deviceValidation.data) {
    return {
      valid: false,
      status: "malformed",
      code: "INVALID_DEVICE_INFO",
      httpStatus: 400,
      error: deviceValidation.error || "A valid Android device identifier is required."
    };
  }
  const clientDevice = deviceValidation.data;
  return withLicenseLock(async () => {
    try {
      const existing = await getLicenseByKeyHash(keyHash, { bypassCache: true });
      if (!existing) {
        return {
          valid: false,
          status: "not_found",
          code: "UNKNOWN_KEY",
          httpStatus: 404,
          error: "License key not found."
        };
      }
      if (existing.status === "revoked") {
        return {
          valid: false,
          status: "revoked",
          code: "LICENSE_REVOKED",
          httpStatus: 403,
          revokedAt: existing.revokedAt,
          error: "This lifetime license has been revoked and is no longer valid."
        };
      }
      if (existing.status === "active" && existing.linkedDevice && existing.linkedDevice.deviceId) {
        if (existing.linkedDevice.deviceId !== clientDevice.deviceId) {
          return {
            valid: false,
            status: "device_mismatch",
            code: "DEVICE_MISMATCH",
            httpStatus: 403,
            error: `This lifetime license is already bound to another phone (${existing.linkedDevice.deviceModel}). One-phone lifetime license policy is strictly enforced.`
          };
        }
        const entitlementToken2 = generateSignedEntitlementToken({
          licenseId: existing.id,
          keyHash: existing.keyHash,
          maskedKey: existing.maskedKey,
          activatedAt: existing.activatedAt || existing.updatedAt || (/* @__PURE__ */ new Date()).toISOString(),
          deviceId: existing.linkedDevice.deviceId,
          bindingVersion: existing.bindingVersion
        });
        return {
          valid: true,
          status: "active",
          code: "LICENSE_VALID",
          httpStatus: 200,
          entitlementToken: entitlementToken2,
          license: buildSafeAndroidLicenseView(existing)
        };
      }
      if (!existing.linkedDevice && existing.lastUnboundDeviceId && existing.lastUnboundDeviceId === clientDevice.deviceId) {
        return {
          valid: false,
          status: "device_mismatch",
          code: "DEVICE_MISMATCH",
          httpStatus: 403,
          error: "This device was unbound from the license and cannot automatically reclaim it. Activate the license on your new Android device first."
        };
      }
      assertEntitlementSigningConfigured();
      const txResult = await serverRunTransaction(async (tx) => {
        const snap = await tx.get("licenses", existing.id);
        if (!snap.exists || !snap.data) {
          throw new Error("License document missing during transaction.");
        }
        const current = normalizeRecordOnRead(snap.data);
        if (current.status === "revoked") {
          return {
            type: "revoked",
            revokedAt: current.revokedAt
          };
        }
        if (current.linkedDevice && current.linkedDevice.deviceId) {
          if (current.linkedDevice.deviceId !== clientDevice.deviceId) {
            return {
              type: "mismatch",
              boundModel: current.linkedDevice.deviceModel
            };
          }
          if (current.status === "active") {
            return { type: "already_active", record: current };
          }
        }
        if (current.lastUnboundDeviceId && current.lastUnboundDeviceId === clientDevice.deviceId) {
          return {
            type: "previous_device_unbound"
          };
        }
        const nowIso = (/* @__PURE__ */ new Date()).toISOString();
        const newLinkedDevice = {
          deviceId: clientDevice.deviceId,
          deviceModel: clientDevice.deviceModel,
          androidVersion: clientDevice.androidVersion,
          appVersion: clientDevice.appVersion,
          linkedAt: nowIso
        };
        const updatedAudit = [...current.auditLog || []];
        updatedAudit.push({
          id: `aud_${Date.now()}_${crypto5.randomBytes(3).toString("hex")}`,
          action: "activated",
          timestamp: nowIso,
          actor: "Zoya Android Phone",
          details: `Lifetime license activated and permanently bound to ${clientDevice.deviceModel} (${clientDevice.deviceId}).`
        });
        const updated = sanitizeRecordForStorage({
          ...current,
          status: "active",
          bindingVersion: current.bindingVersion >= 1 ? current.bindingVersion : 1,
          activatedAt: current.activatedAt || nowIso,
          lastSeenAt: nowIso,
          validationCount: 1,
          linkedDevice: newLinkedDevice,
          lastUnboundAt: current.lastUnboundAt ?? null,
          lastUserUnboundAt: current.lastUserUnboundAt ?? null,
          lastUnboundDeviceId: null,
          deviceFcmToken: null,
          deviceFcmTokenUpdatedAt: null,
          updatedAt: nowIso,
          auditLog: updatedAudit
        });
        tx.set("licenses", current.id, updated);
        return { type: "activated", record: updated };
      });
      if (txResult.type === "revoked") {
        return {
          valid: false,
          status: "revoked",
          code: "LICENSE_REVOKED",
          httpStatus: 403,
          revokedAt: txResult.revokedAt,
          error: "This lifetime license has been revoked."
        };
      }
      if (txResult.type === "previous_device_unbound") {
        return {
          valid: false,
          status: "device_mismatch",
          code: "DEVICE_MISMATCH",
          httpStatus: 403,
          error: "This device was unbound from the license and cannot automatically reclaim it. Activate the license on your new Android device first."
        };
      }
      if (txResult.type === "mismatch") {
        return {
          valid: false,
          status: "device_mismatch",
          code: "DEVICE_MISMATCH",
          httpStatus: 403,
          error: `This lifetime license is already bound to another phone (${txResult.boundModel}). One-phone lifetime license policy is strictly enforced.`
        };
      }
      const saved = txResult.record;
      cacheLicenseRecord(saved);
      allLicensesCache = null;
      const entitlementToken = generateSignedEntitlementToken({
        licenseId: saved.id,
        keyHash: saved.keyHash,
        maskedKey: saved.maskedKey,
        activatedAt: saved.activatedAt || (/* @__PURE__ */ new Date()).toISOString(),
        deviceId: saved.linkedDevice?.deviceId || clientDevice.deviceId,
        bindingVersion: saved.bindingVersion
      });
      return {
        valid: true,
        status: "active",
        code: "LICENSE_VALID",
        httpStatus: 200,
        entitlementToken,
        license: buildSafeAndroidLicenseView(saved)
      };
    } catch (err) {
      if (err instanceof LicenseStorageError) {
        const tokenVerification = verifySignedEntitlementToken(rawToken, keyHash, clientDevice.deviceId);
        if (tokenVerification.valid && tokenVerification.payload) {
          const graceBindingVersion = tokenVerification.payload.bindingVersion;
          return {
            valid: true,
            status: "active",
            code: "LICENSE_VALID",
            httpStatus: 200,
            isOfflineGrace: true,
            entitlementToken: rawToken,
            error: "Server storage is temporarily unavailable. License validated via cryptographic offline grace token on bound device.",
            license: {
              id: tokenVerification.payload.licenseId,
              maskedKey: tokenVerification.payload.maskedKey || maskLicenseKey(normalizedKey).maskedKey,
              licenseType: "Lifetime",
              status: "active",
              customerName: "Lifetime Subscriber",
              activatedAt: tokenVerification.payload.act || (/* @__PURE__ */ new Date()).toISOString(),
              lastSeenAt: (/* @__PURE__ */ new Date()).toISOString(),
              bindingVersion: graceBindingVersion,
              linkedDevice: {
                deviceId: clientDevice.deviceId,
                deviceModel: clientDevice.deviceModel,
                linkedAt: tokenVerification.payload.act || (/* @__PURE__ */ new Date()).toISOString()
              }
            }
          };
        }
        if (tokenVerification.reason?.includes("different Android device")) {
          return {
            valid: false,
            status: "device_mismatch",
            code: "DEVICE_MISMATCH",
            httpStatus: 403,
            error: "Offline grace token was issued to a different Android device."
          };
        }
        return {
          valid: false,
          status: "storage_error",
          code: "STORAGE_UNAVAILABLE",
          httpStatus: 503,
          error: err.message
        };
      }
      throw err;
    }
  });
}
async function verifyLicenseForAndroid(payload) {
  if (!payload || typeof payload !== "object") {
    return {
      valid: false,
      status: "malformed",
      code: "MALFORMED_KEY",
      httpStatus: 400,
      error: "Request payload is required."
    };
  }
  const normalizedKey = normalizeLicenseKey(payload.licenseKey);
  if (!normalizedKey || !isValidLicenseKeyFormat(normalizedKey)) {
    return {
      valid: false,
      status: "malformed",
      code: "MALFORMED_KEY",
      httpStatus: 400,
      error: "License key format is invalid. Expected ZOYA-XXXX-XXXX-XXXX."
    };
  }
  const deviceValidation = validateClientDeviceInfo(payload.deviceInfo);
  if (!deviceValidation.valid || !deviceValidation.data) {
    return {
      valid: false,
      status: "malformed",
      code: "INVALID_DEVICE_INFO",
      httpStatus: 400,
      error: deviceValidation.error || "A valid Android device identifier is required."
    };
  }
  const keyHash = hashLicenseKey(normalizedKey);
  const clientDevice = deviceValidation.data;
  try {
    const existing = await getLicenseByKeyHash(keyHash, { bypassCache: true });
    if (!existing) {
      return {
        valid: false,
        status: "not_found",
        code: "UNKNOWN_KEY",
        httpStatus: 404,
        error: "License key not found."
      };
    }
    if (existing.status === "revoked") {
      return {
        valid: false,
        status: "revoked",
        code: "LICENSE_REVOKED",
        httpStatus: 403,
        revokedAt: existing.revokedAt,
        error: "This lifetime license has been revoked and is no longer valid."
      };
    }
    if (existing.status !== "active" || !existing.linkedDevice || !existing.linkedDevice.deviceId) {
      return {
        valid: false,
        status: "unactivated",
        code: "LICENSE_NOT_ACTIVATED",
        httpStatus: 403,
        error: "This lifetime license has not been activated yet. Activate it first via /api/licenses/activate."
      };
    }
    if (existing.linkedDevice.deviceId !== clientDevice.deviceId) {
      return {
        valid: false,
        status: "device_mismatch",
        code: "DEVICE_MISMATCH",
        httpStatus: 403,
        error: `This lifetime license is bound to another phone (${existing.linkedDevice.deviceModel}). One-phone lifetime license policy is strictly enforced.`
      };
    }
    return {
      valid: true,
      status: "active",
      code: "LICENSE_VALID",
      httpStatus: 200,
      license: buildSafeAndroidLicenseView(existing)
    };
  } catch (err) {
    if (err instanceof LicenseStorageError) {
      return {
        valid: false,
        status: "storage_error",
        code: "STORAGE_UNAVAILABLE",
        httpStatus: 503,
        error: err.message
      };
    }
    throw err;
  }
}
function isLicenseOwnedByAuthenticatedUser(record, user) {
  const normalizedUserEmail = (user.email || "").trim().toLowerCase();
  const normalizedLicenseEmail = (record.customerEmail || "").trim().toLowerCase();
  const hasVerifiedEmailMatch = Boolean(user.emailVerified) && Boolean(normalizedUserEmail) && Boolean(normalizedLicenseEmail) && normalizedLicenseEmail === normalizedUserEmail;
  if (record.userSub && user.googleSub) {
    if (record.userSub !== user.googleSub) {
      return null;
    }
    if (normalizedLicenseEmail && (!user.emailVerified || normalizedLicenseEmail !== normalizedUserEmail)) {
      return null;
    }
    return "user_sub";
  }
  if (hasVerifiedEmailMatch) {
    return "verified_email";
  }
  return null;
}
function selectPrimaryUserLicense(matches) {
  if (matches.length === 0) return null;
  const priority = {
    active: 3,
    unactivated: 2,
    revoked: 1
  };
  const sorted = [...matches].sort((a, b) => {
    const pDiff = priority[b.record.status] - priority[a.record.status];
    if (pDiff !== 0) return pDiff;
    return Date.parse(b.record.createdAt || "") - Date.parse(a.record.createdAt || "");
  });
  return sorted[0];
}
async function findUserOwnedLicenses(user) {
  assertStorageAvailable();
  const normalizedEmail = (user.email || "").trim().toLowerCase();
  const matchedMap = /* @__PURE__ */ new Map();
  try {
    if (useInMemoryStoreForTesting) {
      for (const record of inMemoryTestStore.values()) {
        const matchMethod = isLicenseOwnedByAuthenticatedUser(record, user);
        if (matchMethod) {
          matchedMap.set(record.id, { record, matchMethod });
        }
      }
    } else {
      if (user.googleSub) {
        const subDocs = await serverQueryDocumentsEq("licenses", "userSub", user.googleSub, 10);
        for (const docSnap of subDocs) {
          if (docSnap.data && docSnap.data.id && docSnap.data.keyHash) {
            const normalized = normalizeRecordOnRead(docSnap.data);
            const matchMethod = isLicenseOwnedByAuthenticatedUser(normalized, user);
            if (matchMethod) {
              matchedMap.set(normalized.id, { record: normalized, matchMethod });
            }
          }
        }
      }
      if (user.emailVerified && normalizedEmail) {
        const emailDocs = await serverQueryDocumentsEq(
          "licenses",
          "customerEmail",
          normalizedEmail,
          10
        );
        for (const docSnap of emailDocs) {
          if (docSnap.data && docSnap.data.id && docSnap.data.keyHash) {
            const normalized = normalizeRecordOnRead(docSnap.data);
            const matchMethod = isLicenseOwnedByAuthenticatedUser(normalized, user);
            if (matchMethod && !matchedMap.has(normalized.id)) {
              matchedMap.set(normalized.id, {
                record: normalized,
                matchMethod
              });
            }
          }
        }
      }
    }
  } catch (err) {
    if (err instanceof LicenseStorageError) {
      throw err;
    }
    throw new LicenseStorageError(
      "Persistent license storage (Cloud Firestore) is unavailable. Could not verify license status.",
      err
    );
  }
  return Array.from(matchedMap.values());
}
async function getUserOwnedLicenseSummary(user) {
  const allMatches = await findUserOwnedLicenses(user);
  const primary = selectPrimaryUserLicense(allMatches);
  if (!primary) {
    return {
      status: "not_purchased",
      hasLicense: false,
      license: null,
      licenseCount: 0,
      linkageMode: "user_sub_or_verified_email"
    };
  }
  const rec = primary.record;
  let encryptionConfigured = false;
  try {
    getLicenseEncryptionSecret();
    encryptionConfigured = true;
  } catch {
    encryptionConfigured = false;
  }
  const cooldown = getUserUnbindCooldownStatus(rec);
  return {
    status: rec.status,
    hasLicense: rec.status === "active" || rec.status === "unactivated",
    licenseCount: allMatches.length,
    linkageMode: "user_sub_or_verified_email",
    license: {
      id: rec.id,
      maskedKey: rec.maskedKey,
      licenseType: rec.licenseType,
      status: rec.status,
      createdAt: rec.createdAt,
      activatedAt: rec.activatedAt,
      lastSeenAt: rec.lastSeenAt,
      revokedAt: rec.revokedAt,
      canRevealKey: Boolean(rec.encryptedKey && encryptionConfigured && rec.status !== "revoked"),
      canUnbindDevice: Boolean(
        rec.licenseType === "Lifetime" && rec.status === "active" && rec.linkedDevice && rec.linkedDevice.deviceId && !cooldown.active
      ),
      lastUnboundAt: rec.lastUnboundAt ?? null,
      lastUserUnboundAt: rec.lastUserUnboundAt ?? null,
      nextUnbindAvailableAt: cooldown.active ? cooldown.nextUnbindAvailableAt : null,
      matchMethod: primary.matchMethod,
      linkedDevice: rec.linkedDevice ? {
        deviceModel: rec.linkedDevice.deviceModel,
        androidVersion: rec.linkedDevice.androidVersion ?? null,
        appVersion: rec.linkedDevice.appVersion ?? null,
        linkedAt: rec.linkedDevice.linkedAt
      } : null
    }
  };
}
async function revealLicenseKeyForUser(licenseId, user) {
  const cleanId = sanitizeText(licenseId, 100);
  if (!cleanId) {
    return {
      success: false,
      status: 400,
      error: "License ID is required."
    };
  }
  try {
    const license = await getLicenseById(cleanId);
    if (!license) {
      return {
        success: false,
        status: 404,
        code: "LICENSE_NOT_FOUND",
        error: "License record not found."
      };
    }
    const ownership = isLicenseOwnedByAuthenticatedUser(license, user);
    if (!ownership) {
      return {
        success: false,
        status: 403,
        code: "UNAUTHORIZED",
        error: "You are not authorized to access this license."
      };
    }
    if (license.status === "revoked") {
      return {
        success: false,
        status: 403,
        code: "UNAUTHORIZED",
        error: "Revoked license keys cannot be revealed."
      };
    }
    if (!license.encryptedKey) {
      return {
        success: false,
        status: 404,
        code: "KEY_NOT_RECOVERABLE",
        error: "This license key cannot be recovered in plaintext."
      };
    }
    try {
      const decryptedKey = decryptLicenseKey(license.encryptedKey, license.id);
      if (license.keyHash && hashLicenseKey(decryptedKey) !== license.keyHash) {
        return {
          success: false,
          status: 500,
          code: "DECRYPTION_FAILED",
          error: "License key integrity check failed."
        };
      }
      return {
        success: true,
        status: 200,
        licenseKey: decryptedKey
      };
    } catch (decErr) {
      if (decErr instanceof LicenseEncryptionConfigurationError) {
        return {
          success: false,
          status: 500,
          code: "CONFIGURATION_ERROR",
          error: "License key decryption is currently unavailable on the server."
        };
      }
      return {
        success: false,
        status: 500,
        code: "DECRYPTION_FAILED",
        error: "Failed to decrypt license key."
      };
    }
  } catch (err) {
    if (err instanceof LicenseStorageError) {
      return {
        success: false,
        status: 503,
        error: err.message
      };
    }
    throw err;
  }
}
async function unbindLicenseDeviceForUser(licenseId, user) {
  const normalizedUserEmail = (user?.email || "").trim().toLowerCase();
  if (!user || !user.emailVerified || !normalizedUserEmail) {
    return {
      success: false,
      status: 403,
      code: "UNAUTHORIZED",
      error: "You are not authorized to unbind this license."
    };
  }
  let requestedCleanId = null;
  if (licenseId !== void 0 && licenseId !== null) {
    const cleanId = sanitizeText(licenseId, 100);
    if (!cleanId) {
      return {
        success: false,
        status: 400,
        error: "License ID is required."
      };
    }
    requestedCleanId = cleanId;
  }
  return withLicenseLock(async () => {
    try {
      assertStorageAvailable();
      const ownedMatches = await findUserOwnedLicenses(user);
      let targetLicenseId;
      if (requestedCleanId !== null) {
        const ownedTarget = ownedMatches.find((m) => m.record.id === requestedCleanId);
        if (!ownedTarget) {
          return {
            success: false,
            status: 403,
            code: "UNAUTHORIZED",
            error: "You are not authorized to unbind this license."
          };
        }
        targetLicenseId = ownedTarget.record.id;
      } else {
        const primary = selectPrimaryUserLicense(ownedMatches);
        if (!primary) {
          return {
            success: false,
            status: 403,
            code: "UNAUTHORIZED",
            error: "You are not authorized to unbind this license."
          };
        }
        targetLicenseId = primary.record.id;
      }
      const txResult = await serverRunTransaction(async (tx) => {
        const snap = await tx.get("licenses", targetLicenseId);
        if (!snap.exists || !snap.data) {
          return { type: "not_found" };
        }
        const current = normalizeRecordOnRead(snap.data);
        const ownership = isLicenseOwnedByAuthenticatedUser(current, user);
        if (!ownership) {
          return { type: "unauthorized" };
        }
        if (current.status === "revoked") {
          return { type: "revoked" };
        }
        if (current.status !== "active" || !current.linkedDevice || !current.linkedDevice.deviceId) {
          return { type: "not_bound" };
        }
        const nowMs = Date.now();
        const cooldown = getUserUnbindCooldownStatus(current, nowMs);
        if (cooldown.active) {
          return {
            type: "cooldown",
            nextUnbindAvailableAt: cooldown.nextUnbindAvailableAt
          };
        }
        const nowIso = new Date(nowMs).toISOString();
        const mutation = buildUnboundLicenseMutation({
          current,
          nowIso,
          initiatedBy: "user",
          actorLabel: `Account Owner <${user.email}>`,
          auditAction: "device_unbound",
          userSubToPersist: current.userSub || user.googleSub,
          buildAuditDetails: ({ prevDeviceLabel, nextBindingVersion }) => `Device unbound by license owner (${user.email}, match: ${ownership}, binding v${nextBindingVersion}). Released from ${prevDeviceLabel}.`
        });
        tx.set("licenses", current.id, mutation.updated);
        return {
          type: "success",
          record: mutation.updated,
          prevDeviceModel: mutation.prevDeviceModel,
          capturedDeviceId: mutation.capturedDeviceId,
          capturedFcmToken: mutation.capturedFcmToken,
          capturedBindingVersion: mutation.capturedBindingVersion,
          eventId: mutation.eventId
        };
      });
      if (txResult.type === "not_found") {
        return {
          success: false,
          status: 404,
          code: "LICENSE_NOT_FOUND",
          error: "License record not found."
        };
      }
      if (txResult.type === "unauthorized") {
        return {
          success: false,
          status: 403,
          code: "UNAUTHORIZED",
          error: "You are not authorized to unbind this license."
        };
      }
      if (txResult.type === "revoked") {
        return {
          success: false,
          status: 403,
          code: "LICENSE_REVOKED",
          error: "Revoked licenses cannot be unbound."
        };
      }
      if (txResult.type === "not_bound") {
        return {
          success: false,
          status: 400,
          code: "LICENSE_NOT_BOUND",
          error: "This license is not currently bound to an active device."
        };
      }
      if (txResult.type === "cooldown") {
        return {
          success: false,
          status: 429,
          code: "UNBIND_COOLDOWN_ACTIVE",
          nextUnbindAvailableAt: txResult.nextUnbindAvailableAt,
          error: txResult.nextUnbindAvailableAt ? `You can unbind this license once every 24 hours. Next unbind available after ${txResult.nextUnbindAvailableAt}.` : "You can unbind this license once every 24 hours. Please try again later."
        };
      }
      const saved = txResult.record;
      invalidateLicenseCaches(saved.id, saved.keyHash);
      let fcmNotification;
      try {
        fcmNotification = await sendLicenseDeviceFcmNotification({
          fcmToken: txResult.capturedFcmToken,
          deviceId: txResult.capturedDeviceId,
          eventId: txResult.eventId,
          eventType: "license_unbound",
          licenseId: saved.id,
          maskedKey: saved.maskedKey,
          bindingVersion: txResult.capturedBindingVersion,
          initiatedBy: "user",
          timestamp: saved.lastUnboundAt || saved.updatedAt
        });
      } catch {
      }
      const licenseSummary = await getUserOwnedLicenseSummary(user);
      return {
        success: true,
        status: 200,
        message: `Device "${txResult.prevDeviceModel}" has been unbound. Your license remains linked to your Google account and is ready to activate on a new Android phone.`,
        licenseSummary,
        fcmNotification
      };
    } catch (err) {
      if (err instanceof LicenseStorageError) {
        return {
          success: false,
          status: 503,
          code: "STORAGE_UNAVAILABLE",
          error: err.message
        };
      }
      throw new LicenseStorageError(
        "Persistent license storage (Cloud Firestore) failed while unbinding license device.",
        err
      );
    }
  });
}
async function logoutLicenseForUser(licenseId, user) {
  const cleanId = sanitizeText(licenseId, 100);
  if (!cleanId) {
    return {
      success: false,
      status: 400,
      error: "License ID is required."
    };
  }
  try {
    assertStorageAvailable();
    const snap = await serverGetDocumentById("licenses", cleanId);
    if (!snap.exists || !snap.data) {
      return {
        success: false,
        status: 404,
        code: "LICENSE_NOT_FOUND",
        error: "License record not found."
      };
    }
    const current = normalizeRecordOnRead(snap.data);
    const ownership = isLicenseOwnedByAuthenticatedUser(current, user);
    if (!ownership) {
      return {
        success: false,
        status: 403,
        code: "UNAUTHORIZED",
        error: "You are not authorized to access or log out this license."
      };
    }
    return {
      success: true,
      status: 200,
      loggedOut: true,
      deviceBindingPreserved: true,
      message: "License logged out of your website session. Your Android device binding remains active and unchanged."
    };
  } catch (err) {
    if (err instanceof LicenseStorageError) {
      return {
        success: false,
        status: 503,
        code: "STORAGE_UNAVAILABLE",
        error: err.message
      };
    }
    throw new LicenseStorageError(
      "Persistent license storage (Cloud Firestore) failed while verifying license logout.",
      err
    );
  }
}
var CANONICAL_OWNER_EMAIL = "riyajulansari113b@gmail.com";
var CANONICAL_OWNER_DEVICE_MODEL = "Realme P1 5G";
function normalizeCanonicalOwnerDeviceModel(rawModel) {
  const trimmed = typeof rawModel === "string" ? rawModel.trim().replace(/\s+/g, " ") : "";
  if (!trimmed) return "";
  if (trimmed === CANONICAL_OWNER_DEVICE_MODEL || /^(?:realme\s+)?RMX3870$/i.test(trimmed)) {
    return CANONICAL_OWNER_DEVICE_MODEL;
  }
  return trimmed;
}
function extractVerifiedUnboundDeviceFromAudit(record, expectedDeviceId) {
  const entries = Array.isArray(record.auditLog) ? [...record.auditLog].reverse() : [];
  const patterns = [
    /Released from (.+?) \(([^()]+)\)\./i,
    /permanently bound to (.+?) \(([^()]+)\)\./i,
    /Verified owner device binding restored to (.+?) \(([^()]+)\)/i
  ];
  for (const entry of entries) {
    const details = typeof entry?.details === "string" ? entry.details : "";
    for (const regex of patterns) {
      const match = details.match(regex);
      if (match) {
        const rawModel = match[1]?.trim() || "";
        const id = match[2]?.trim() || "";
        if (id === expectedDeviceId && rawModel.length >= 2) {
          return {
            deviceId: id,
            deviceModel: normalizeCanonicalOwnerDeviceModel(rawModel),
            rawDeviceModel: rawModel
          };
        }
      }
    }
  }
  return null;
}
async function restoreOwnerDeviceBindingByAdmin(licenseId, input, admin) {
  if (!admin || admin.role !== "admin") {
    return {
      success: false,
      status: 401,
      code: "UNAUTHORIZED",
      error: "Unauthorized administrator session."
    };
  }
  const cleanId = sanitizeText(licenseId, 100);
  if (!cleanId) {
    return {
      success: false,
      status: 400,
      error: "License ID is required."
    };
  }
  if (!isValidDeviceId(input?.deviceId)) {
    return {
      success: false,
      status: 400,
      code: "UNVERIFIABLE_DEVICE_IDENTITY",
      error: "A valid, verified Android deviceId is required to restore an owner device binding. Device IDs are never guessed or fabricated."
    };
  }
  const requestedDeviceId = String(input.deviceId).trim();
  const expectedModel = typeof input?.expectedDeviceModel === "string" ? input.expectedDeviceModel.trim() : "";
  const reason = sanitizeText(input?.reason, 300) || "Restored verified owner device binding after accidental test unbind";
  return withLicenseLock(async () => {
    try {
      assertStorageAvailable();
      const txResult = await serverRunTransaction(async (tx) => {
        const snap = await tx.get("licenses", cleanId);
        if (!snap.exists || !snap.data) {
          return { type: "not_found" };
        }
        const current = normalizeRecordOnRead(snap.data);
        if (current.status === "revoked") {
          return { type: "revoked" };
        }
        const normalizedOwnerEmail = (current.customerEmail || "").trim().toLowerCase();
        if (normalizedOwnerEmail !== CANONICAL_OWNER_EMAIL) {
          return { type: "non_owner" };
        }
        if (current.status === "active" && current.linkedDevice && current.linkedDevice.deviceId) {
          if (current.linkedDevice.deviceId === requestedDeviceId) {
            return { type: "already_bound_same" };
          }
          return { type: "bound_different" };
        }
        if (!expectedModel || expectedModel !== CANONICAL_OWNER_DEVICE_MODEL) {
          return {
            type: "mismatch",
            reason: `Owner device restoration requires expectedDeviceModel to equal exactly "${CANONICAL_OWNER_DEVICE_MODEL}".`
          };
        }
        if (!current.lastUnboundDeviceId) {
          return {
            type: "unverifiable",
            reason: "License record does not have a recorded lastUnboundDeviceId to verify against."
          };
        }
        if (current.lastUnboundDeviceId !== requestedDeviceId) {
          return {
            type: "mismatch",
            reason: "Supplied deviceId does not match the license record lastUnboundDeviceId."
          };
        }
        const auditDevice = extractVerifiedUnboundDeviceFromAudit(current, requestedDeviceId);
        if (!auditDevice) {
          return {
            type: "unverifiable",
            reason: "Could not corroborate the unbound device identity and model in the license audit history."
          };
        }
        if (auditDevice.deviceModel !== CANONICAL_OWNER_DEVICE_MODEL || auditDevice.deviceModel !== expectedModel) {
          return {
            type: "mismatch",
            reason: `Verified audit history device model ("${auditDevice.deviceModel}") does not match the required model ("${CANONICAL_OWNER_DEVICE_MODEL}").`
          };
        }
        const nowIso = (/* @__PURE__ */ new Date()).toISOString();
        const actorLabel = `${admin.name} <${admin.email}>`;
        const safeBindingVersion = current.bindingVersion >= 1 ? current.bindingVersion : 1;
        const restoredLinkedDevice = {
          deviceId: auditDevice.deviceId,
          deviceModel: auditDevice.deviceModel,
          androidVersion: typeof input?.androidVersion === "string" && input.androidVersion.trim() ? input.androidVersion.trim().slice(0, 60) : null,
          appVersion: typeof input?.appVersion === "string" && input.appVersion.trim() ? input.appVersion.trim().slice(0, 60) : null,
          linkedAt: nowIso
        };
        const auditEntry = {
          id: `aud_${Date.now()}_${crypto5.randomBytes(3).toString("hex")}`,
          action: "activated",
          timestamp: nowIso,
          actor: actorLabel,
          details: `Verified owner device binding restored to ${auditDevice.deviceModel} (${auditDevice.deviceId}) (binding v${safeBindingVersion}). Reason: ${reason}`
        };
        const updated = sanitizeRecordForStorage({
          ...current,
          status: "active",
          linkedDevice: restoredLinkedDevice,
          lastUnboundDeviceId: null,
          activatedAt: current.activatedAt || nowIso,
          lastSeenAt: nowIso,
          bindingVersion: safeBindingVersion,
          updatedAt: nowIso,
          auditLog: [...current.auditLog || [], auditEntry]
        });
        tx.set("licenses", current.id, updated);
        return {
          type: "success",
          record: updated
        };
      });
      if (txResult.type === "not_found") {
        return {
          success: false,
          status: 404,
          code: "LICENSE_NOT_FOUND",
          error: "License record not found."
        };
      }
      if (txResult.type === "revoked") {
        return {
          success: false,
          status: 400,
          code: "LICENSE_REVOKED",
          error: "Cannot restore device binding on a revoked license."
        };
      }
      if (txResult.type === "non_owner") {
        return {
          success: false,
          status: 403,
          code: "FORBIDDEN_NON_OWNER",
          error: "Owner-device restoration is strictly restricted to the verified owner account. Arbitrary users cannot reclaim previously unbound devices."
        };
      }
      if (txResult.type === "already_bound_same") {
        return {
          success: false,
          status: 400,
          code: "ALREADY_BOUND_TO_DEVICE",
          error: "This license is already actively bound to this verified device."
        };
      }
      if (txResult.type === "bound_different") {
        return {
          success: false,
          status: 409,
          code: "BOUND_TO_DIFFERENT_DEVICE",
          error: "This license is currently actively bound to another device."
        };
      }
      if (txResult.type === "unverifiable") {
        return {
          success: false,
          status: 400,
          code: "UNVERIFIABLE_DEVICE_IDENTITY",
          error: txResult.reason
        };
      }
      if (txResult.type === "mismatch") {
        return {
          success: false,
          status: 403,
          code: "DEVICE_IDENTITY_MISMATCH",
          error: txResult.reason
        };
      }
      const saved = txResult.record;
      invalidateLicenseCaches(saved.id, saved.keyHash);
      return {
        success: true,
        license: sanitizeLicenseForResponse(saved)
      };
    } catch (err) {
      if (err instanceof LicenseStorageError) {
        return {
          success: false,
          status: 503,
          code: "STORAGE_UNAVAILABLE",
          error: err.message
        };
      }
      throw new LicenseStorageError(
        "Persistent license storage (Cloud Firestore) failed while restoring owner device binding.",
        err
      );
    }
  });
}
async function registerLicenseDeviceFcmToken(payload) {
  if (!payload || typeof payload !== "object") {
    return {
      success: false,
      httpStatus: 400,
      code: "MALFORMED_KEY",
      error: "Request payload is required."
    };
  }
  const normalizedKey = normalizeLicenseKey(payload.licenseKey);
  if (!normalizedKey || !isValidLicenseKeyFormat(normalizedKey)) {
    return {
      success: false,
      httpStatus: 400,
      code: "MALFORMED_KEY",
      error: "License key format is invalid. Expected ZOYA-XXXX-XXXX-XXXX."
    };
  }
  const rawDeviceId = payload.deviceId !== void 0 ? payload.deviceId : payload.deviceInfo && typeof payload.deviceInfo === "object" ? payload.deviceInfo.deviceId : void 0;
  if (!isValidDeviceId(rawDeviceId)) {
    return {
      success: false,
      httpStatus: 400,
      code: "INVALID_DEVICE_INFO",
      error: "A valid Android deviceId is required."
    };
  }
  const cleanDeviceId = String(rawDeviceId).trim();
  const rawFcmToken = payload.fcmToken !== void 0 ? payload.fcmToken : payload.token;
  if (!isValidFcmRegistrationToken(rawFcmToken)) {
    return {
      success: false,
      httpStatus: 400,
      code: "INVALID_FCM_TOKEN",
      error: "A valid FCM registration token is required."
    };
  }
  const cleanFcmToken = String(rawFcmToken).trim();
  const keyHash = hashLicenseKey(normalizedKey);
  return withLicenseLock(async () => {
    try {
      assertStorageAvailable();
      const existing = await getLicenseByKeyHash(keyHash, { bypassCache: true });
      if (!existing) {
        return {
          success: false,
          httpStatus: 404,
          code: "UNKNOWN_KEY",
          error: "License key not found."
        };
      }
      const txResult = await serverRunTransaction(async (tx) => {
        const snap = await tx.get("licenses", existing.id);
        if (!snap.exists || !snap.data) {
          return { type: "not_found" };
        }
        const current = normalizeRecordOnRead(snap.data);
        if (current.status === "revoked") {
          return { type: "revoked" };
        }
        if (current.status !== "active" || !current.linkedDevice || !current.linkedDevice.deviceId) {
          return { type: "unactivated" };
        }
        if (current.linkedDevice.deviceId !== cleanDeviceId) {
          return { type: "mismatch" };
        }
        if (current.deviceFcmToken === cleanFcmToken) {
          return {
            type: "unchanged",
            record: current,
            updatedAt: current.deviceFcmTokenUpdatedAt || current.updatedAt
          };
        }
        const nowIso = (/* @__PURE__ */ new Date()).toISOString();
        const hadExistingToken = Boolean(current.deviceFcmToken);
        const updated = sanitizeRecordForStorage({
          ...current,
          deviceFcmToken: cleanFcmToken,
          deviceFcmTokenUpdatedAt: nowIso,
          updatedAt: nowIso
        });
        tx.set("licenses", current.id, updated);
        return {
          type: "saved",
          record: updated,
          replaced: hadExistingToken,
          updatedAt: nowIso
        };
      });
      if (txResult.type === "not_found") {
        return {
          success: false,
          httpStatus: 404,
          code: "UNKNOWN_KEY",
          error: "License key not found."
        };
      }
      if (txResult.type === "revoked") {
        return {
          success: false,
          httpStatus: 403,
          code: "LICENSE_REVOKED",
          error: "This lifetime license has been revoked and cannot register an FCM token."
        };
      }
      if (txResult.type === "unactivated") {
        return {
          success: false,
          httpStatus: 403,
          code: "LICENSE_UNACTIVATED",
          error: "License must be actively bound to this device before registering an FCM token."
        };
      }
      if (txResult.type === "mismatch") {
        return {
          success: false,
          httpStatus: 403,
          code: "DEVICE_MISMATCH",
          error: "This license is bound to a different Android device."
        };
      }
      if (txResult.type === "unchanged") {
        return {
          success: true,
          httpStatus: 200,
          registered: true,
          replaced: false,
          updatedAt: txResult.updatedAt,
          code: "FCM_TOKEN_REGISTERED"
        };
      }
      invalidateLicenseCaches(txResult.record.id, txResult.record.keyHash);
      return {
        success: true,
        httpStatus: 200,
        registered: true,
        replaced: txResult.replaced,
        updatedAt: txResult.updatedAt,
        code: "FCM_TOKEN_REGISTERED"
      };
    } catch (err) {
      if (err instanceof LicenseStorageError) {
        return {
          success: false,
          httpStatus: 503,
          code: "STORAGE_UNAVAILABLE",
          error: err.message
        };
      }
      throw new LicenseStorageError(
        "Persistent license storage (Cloud Firestore) failed while registering device FCM token.",
        err
      );
    }
  });
}

// server/rateLimit.ts
var buckets = /* @__PURE__ */ new Map();
function getClientIdentifier(req) {
  const headers = req.headers || {};
  const forwarded = headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim().length > 0) {
    return forwarded.split(",")[0].trim();
  }
  if (Array.isArray(forwarded) && forwarded.length > 0) {
    return String(forwarded[0]).split(",")[0].trim();
  }
  const realIp = headers["x-real-ip"];
  if (typeof realIp === "string" && realIp.trim().length > 0) {
    return realIp.trim();
  }
  const socketAddr = req.socket?.remoteAddress;
  if (socketAddr) {
    return socketAddr;
  }
  return "unknown-client";
}
function checkRateLimit(req, options) {
  const clientIp = getClientIdentifier(req);
  const key = `${options.namespace}:${clientIp}`;
  const now = Date.now();
  const windowStart = now - options.windowMs;
  let bucket = buckets.get(key);
  if (!bucket) {
    bucket = { timestamps: [] };
    buckets.set(key, bucket);
  }
  bucket.timestamps = bucket.timestamps.filter((ts) => ts > windowStart);
  if (bucket.timestamps.length >= options.maxRequests) {
    const oldestInWindow = bucket.timestamps[0] || now;
    const retryAfterMs = Math.max(1e3, options.windowMs - (now - oldestInWindow));
    const retryAfterSeconds = Math.ceil(retryAfterMs / 1e3);
    return {
      allowed: false,
      remaining: 0,
      retryAfterSeconds,
      limit: options.maxRequests
    };
  }
  bucket.timestamps.push(now);
  if (buckets.size > 5e3) {
    for (const [k, v] of buckets.entries()) {
      const active = v.timestamps.filter((ts) => ts > now - 36e5);
      if (active.length === 0) {
        buckets.delete(k);
      } else {
        v.timestamps = active;
      }
    }
  }
  return {
    allowed: true,
    remaining: Math.max(0, options.maxRequests - bucket.timestamps.length),
    retryAfterSeconds: 0,
    limit: options.maxRequests
  };
}
function applyRateLimitHeaders(res, result) {
  if (res.writableEnded || res.headersSent) return;
  res.setHeader("X-RateLimit-Limit", String(result.limit));
  res.setHeader("X-RateLimit-Remaining", String(result.remaining));
  if (!result.allowed && result.retryAfterSeconds > 0) {
    res.setHeader("Retry-After", String(result.retryAfterSeconds));
  }
}

// server/userAuth.ts
import crypto6 from "crypto";
var GOOGLE_AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
var GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
var GOOGLE_JWKS_ENDPOINT = "https://www.googleapis.com/oauth2/v3/certs";
var VALID_GOOGLE_ISSUERS = /* @__PURE__ */ new Set(["https://accounts.google.com", "accounts.google.com"]);
var USER_SESSION_COOKIE_NAME = "zoya_user_session";
var OAUTH_TX_COOKIE_NAME = "zoya_oauth_tx";
var SESSION_TTL_SECONDS = 60 * 60 * 24 * 7;
var OAUTH_TX_TTL_SECONDS = 60 * 10;
var CLOCK_SKEW_SECONDS = 30;
var UserAuthConfigError = class extends Error {
  constructor(message) {
    super(message);
    this.status = 503;
    this.code = "OAUTH_NOT_CONFIGURED";
    this.name = "UserAuthConfigError";
  }
};
var UserAuthStorageError = class extends Error {
  constructor(message, cause) {
    super(message);
    this.cause = cause;
    this.status = 503;
    this.code = "STORAGE_UNAVAILABLE";
    this.name = "UserAuthStorageError";
  }
};
var cachedGoogleJwks = null;
var customJwksProviderForTests = null;
function getGoogleOAuthConfigStatus() {
  const missing = [];
  const clientId = (process.env.GOOGLE_CLIENT_ID || "").trim();
  const clientSecret = (process.env.GOOGLE_CLIENT_SECRET || "").trim();
  const sessionSecret = (process.env.SESSION_SECRET || "").trim();
  if (!clientId) missing.push("GOOGLE_CLIENT_ID");
  if (!clientSecret) missing.push("GOOGLE_CLIENT_SECRET");
  if (!sessionSecret || Buffer.byteLength(sessionSecret, "utf-8") < 32) {
    missing.push("SESSION_SECRET");
  }
  return {
    configured: missing.length === 0,
    missing
  };
}
function getGoogleOAuthConfig() {
  const status = getGoogleOAuthConfigStatus();
  if (!status.configured) {
    throw new UserAuthConfigError(
      "Google sign-in is not yet configured on the server. Required environment variables must be set by the site administrator."
    );
  }
  const redirectUriOverride = (process.env.GOOGLE_REDIRECT_URI || "").trim() || null;
  return {
    clientId: (process.env.GOOGLE_CLIENT_ID || "").trim(),
    clientSecret: (process.env.GOOGLE_CLIENT_SECRET || "").trim(),
    redirectUriOverride,
    sessionSecret: (process.env.SESSION_SECRET || "").trim()
  };
}
function getSessionSecretOrNull() {
  const raw = (process.env.SESSION_SECRET || "").trim();
  if (!raw || Buffer.byteLength(raw, "utf-8") < 32) {
    return null;
  }
  return raw;
}
function deriveAesKey(secret, purpose) {
  return crypto6.createHash("sha256").update(`zoya_auth_v1:${purpose}:${secret}`).digest();
}
function deriveHmacKey(secret, purpose) {
  return crypto6.createHash("sha256").update(`zoya_hmac_v1:${purpose}:${secret}`).digest();
}
function timingSafeStringEqual(a, b) {
  const bufA = Buffer.from(a, "utf-8");
  const bufB = Buffer.from(b, "utf-8");
  if (bufA.length !== bufB.length) return false;
  return crypto6.timingSafeEqual(bufA, bufB);
}
function generateOAuthSecurityParams() {
  const state = crypto6.randomBytes(32).toString("base64url");
  const nonce = crypto6.randomBytes(32).toString("base64url");
  const codeVerifier = crypto6.randomBytes(32).toString("base64url");
  const codeChallenge = crypto6.createHash("sha256").update(codeVerifier).digest("base64url");
  return { state, nonce, codeVerifier, codeChallenge };
}
function sealOAuthTransaction(payload, sessionSecret) {
  const key = deriveAesKey(sessionSecret, "oauth_tx");
  const iv = crypto6.randomBytes(12);
  const cipher = crypto6.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from("zoya_oauth_tx_v1", "utf-8"));
  const plaintext = JSON.stringify(payload);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf-8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString("base64url")}.${authTag.toString("base64url")}.${encrypted.toString("base64url")}`;
}
function unsealOAuthTransaction(sealed, sessionSecret) {
  if (!sealed || typeof sealed !== "string") return null;
  const parts = sealed.split(".");
  if (parts.length !== 3) return null;
  try {
    const iv = Buffer.from(parts[0], "base64url");
    const authTag = Buffer.from(parts[1], "base64url");
    const ciphertext = Buffer.from(parts[2], "base64url");
    if (iv.length !== 12 || authTag.length !== 16 || ciphertext.length === 0) {
      return null;
    }
    const key = deriveAesKey(sessionSecret, "oauth_tx");
    const decipher = crypto6.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(Buffer.from("zoya_oauth_tx_v1", "utf-8"));
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf-8");
    const parsed = JSON.parse(decrypted);
    if (!parsed || typeof parsed.state !== "string" || typeof parsed.nonce !== "string" || typeof parsed.codeVerifier !== "string" || typeof parsed.redirectUri !== "string" || typeof parsed.exp !== "number") {
      return null;
    }
    if (parsed.exp < Math.floor(Date.now() / 1e3)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}
function resolveRequestOrigin(req) {
  const forwardedProto = req.headers["x-forwarded-proto"];
  const rawProto = Array.isArray(forwardedProto) ? forwardedProto[0] : forwardedProto;
  const forwardedHost = req.headers["x-forwarded-host"];
  const rawHost = Array.isArray(forwardedHost) ? forwardedHost[0] : forwardedHost || req.headers.host || "";
  const host = String(rawHost).split(",")[0].trim();
  const isLocalHost = host.startsWith("localhost") || host.startsWith("127.0.0.1") || host.startsWith("[::1]");
  const proto = rawProto ? String(rawProto).split(",")[0].trim() : isLocalHost ? "http" : "https";
  if (host) {
    return `${proto}://${host}`;
  }
  return (process.env.PUBLIC_SITE_URL || "https://zoyalive.vercel.app").replace(/\/+$/, "");
}
function isHttpsRequest(req) {
  return resolveRequestOrigin(req).startsWith("https://");
}
function isEmbeddedPreviewHost(req) {
  const origin = resolveRequestOrigin(req).toLowerCase();
  return origin.includes(".run.app");
}
function resolveGoogleRedirectUri(req, override) {
  if (override) {
    return override;
  }
  const origin = resolveRequestOrigin(req);
  return `${origin}/api/auth/google/callback`;
}
function parseCookies(reqHeaders) {
  const result = {};
  const rawCookie = reqHeaders["cookie"] || reqHeaders["Cookie"];
  const headerList = Array.isArray(rawCookie) ? rawCookie : typeof rawCookie === "string" ? [rawCookie] : [];
  for (const header of headerList) {
    for (const part of header.split(";")) {
      const idx = part.indexOf("=");
      if (idx <= 0) continue;
      const name = part.slice(0, idx).trim();
      const value = part.slice(idx + 1).trim();
      if (name) {
        result[name] = value;
      }
    }
  }
  return result;
}
function appendSetCookieHeader(res, cookieValue) {
  const existing = res.getHeader("Set-Cookie");
  if (!existing) {
    res.setHeader("Set-Cookie", cookieValue);
  } else if (Array.isArray(existing)) {
    res.setHeader("Set-Cookie", [...existing, cookieValue]);
  } else {
    res.setHeader("Set-Cookie", [String(existing), cookieValue]);
  }
}
function buildCookieString(name, value, options) {
  const parts = [
    `${name}=${value}`,
    `Path=${options.path || "/"}`,
    "HttpOnly",
    `SameSite=${options.sameSite}`,
    `Max-Age=${options.maxAge}`
  ];
  if (options.secure) {
    parts.push("Secure");
  }
  return parts.join("; ");
}
function setOAuthTxCookie(req, res, sealedValue, mode) {
  const secure = isHttpsRequest(req);
  const sameSite = secure && (mode === "popup" || isEmbeddedPreviewHost(req)) ? "None" : "Lax";
  appendSetCookieHeader(
    res,
    buildCookieString(OAUTH_TX_COOKIE_NAME, sealedValue, {
      maxAge: OAUTH_TX_TTL_SECONDS,
      secure,
      sameSite
    })
  );
}
function clearOAuthTxCookie(req, res) {
  const secure = isHttpsRequest(req);
  const sameSite = secure && isEmbeddedPreviewHost(req) ? "None" : "Lax";
  appendSetCookieHeader(
    res,
    buildCookieString(OAUTH_TX_COOKIE_NAME, "", {
      maxAge: 0,
      secure,
      sameSite
    })
  );
}
function signSessionCookieValue(sessionId, sessionSecret) {
  const sig = crypto6.createHmac("sha256", deriveHmacKey(sessionSecret, "session_cookie")).update(sessionId).digest("base64url");
  return `${sessionId}.${sig}`;
}
function verifySignedSessionCookieValue(rawCookie, sessionSecret) {
  if (!rawCookie || typeof rawCookie !== "string") return null;
  const parts = rawCookie.split(".");
  if (parts.length !== 2) return null;
  const [sessionId, sig] = parts;
  if (!sessionId || !sig || sessionId.length < 32 || sessionId.length > 128) {
    return null;
  }
  const expectedSig = crypto6.createHmac("sha256", deriveHmacKey(sessionSecret, "session_cookie")).update(sessionId).digest("base64url");
  if (!timingSafeStringEqual(sig, expectedSig)) {
    return null;
  }
  return sessionId;
}
function hashSessionId(sessionId) {
  return crypto6.createHash("sha256").update(`zoya_session_v1:${sessionId}`).digest("hex");
}
function setUserSessionCookie(req, res, signedValue) {
  const secure = isHttpsRequest(req);
  const sameSite = secure && isEmbeddedPreviewHost(req) ? "None" : "Lax";
  appendSetCookieHeader(
    res,
    buildCookieString(USER_SESSION_COOKIE_NAME, signedValue, {
      maxAge: SESSION_TTL_SECONDS,
      secure,
      sameSite
    })
  );
}
function clearUserSessionCookie(req, res) {
  const secure = isHttpsRequest(req);
  const sameSite = secure && isEmbeddedPreviewHost(req) ? "None" : "Lax";
  appendSetCookieHeader(
    res,
    buildCookieString(USER_SESSION_COOKIE_NAME, "", {
      maxAge: 0,
      secure,
      sameSite
    })
  );
}
function verifySameOriginRequest(req) {
  const expectedOrigin = resolveRequestOrigin(req);
  const originHeader = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
  const refererHeader = typeof req.headers.referer === "string" ? req.headers.referer.trim() : "";
  if (originHeader) {
    return originHeader.replace(/\/+$/, "") === expectedOrigin.replace(/\/+$/, "");
  }
  if (refererHeader) {
    try {
      const refOrigin = new URL(refererHeader).origin;
      return refOrigin.replace(/\/+$/, "") === expectedOrigin.replace(/\/+$/, "");
    } catch {
      return false;
    }
  }
  const secFetchSite = typeof req.headers["sec-fetch-site"] === "string" ? req.headers["sec-fetch-site"].toLowerCase() : "";
  if (secFetchSite === "cross-site") {
    return false;
  }
  return true;
}
function applyAuthSecurityHeaders(req, res) {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Vary", "Origin, Cookie");
  const expectedOrigin = resolveRequestOrigin(req);
  const reqOrigin = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
  if (reqOrigin && reqOrigin.replace(/\/+$/, "") === expectedOrigin.replace(/\/+$/, "")) {
    res.setHeader("Access-Control-Allow-Origin", reqOrigin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Accept");
  }
}
function createGoogleAuthorizationStart(req, mode) {
  const config = getGoogleOAuthConfig();
  const redirectUri = resolveGoogleRedirectUri(req, config.redirectUriOverride);
  const { state, nonce, codeVerifier, codeChallenge } = generateOAuthSecurityParams();
  const nowSec = Math.floor(Date.now() / 1e3);
  const txPayload = {
    state,
    nonce,
    codeVerifier,
    redirectUri,
    mode,
    createdAt: nowSec,
    exp: nowSec + OAUTH_TX_TTL_SECONDS
  };
  const sealedTxCookie = sealOAuthTransaction(txPayload, config.sessionSecret);
  const params = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "openid email profile",
    state,
    nonce,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    prompt: "select_account"
  });
  return {
    authorizationUrl: `${GOOGLE_AUTH_ENDPOINT}?${params.toString()}`,
    sealedTxCookie
  };
}
async function fetchGoogleJwks(forceRefresh = false) {
  if (customJwksProviderForTests) {
    return customJwksProviderForTests();
  }
  const now = Date.now();
  if (!forceRefresh && cachedGoogleJwks && cachedGoogleJwks.expiresAt > now) {
    return cachedGoogleJwks.keys;
  }
  const response = await fetch(GOOGLE_JWKS_ENDPOINT, {
    method: "GET",
    headers: { Accept: "application/json" }
  });
  if (!response.ok) {
    throw new Error(`Failed to fetch Google OIDC public keys (HTTP ${response.status}).`);
  }
  const body = await response.json();
  if (!body || !Array.isArray(body.keys) || body.keys.length === 0) {
    throw new Error("Google JWKS response did not contain valid public keys.");
  }
  let maxAgeSec = 3600;
  const cacheControl = response.headers.get("cache-control") || "";
  const match = cacheControl.match(/max-age=(\d+)/i);
  if (match) {
    const parsed = Number(match[1]);
    if (Number.isFinite(parsed) && parsed > 60) {
      maxAgeSec = Math.min(parsed, 86400);
    }
  }
  cachedGoogleJwks = {
    keys: body.keys,
    expiresAt: now + maxAgeSec * 1e3
  };
  return body.keys;
}
async function verifyGoogleIdToken(idToken, expectedClientId, expectedNonce) {
  if (!idToken || typeof idToken !== "string") {
    throw new Error("Missing Google ID token.");
  }
  const parts = idToken.split(".");
  if (parts.length !== 3) {
    throw new Error("Malformed Google ID token.");
  }
  const [headerB64, payloadB64, signatureB64] = parts;
  let header;
  let payload;
  try {
    header = JSON.parse(Buffer.from(headerB64, "base64url").toString("utf-8"));
    payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf-8"));
  } catch {
    throw new Error("Failed to decode Google ID token.");
  }
  if (header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid.trim()) {
    throw new Error("Unsupported or missing Google ID token signing algorithm/key ID.");
  }
  let keys = await fetchGoogleJwks(false);
  let matchingKey = keys.find((k) => k.kid === header.kid && k.kty === "RSA");
  if (!matchingKey) {
    keys = await fetchGoogleJwks(true);
    matchingKey = keys.find((k) => k.kid === header.kid && k.kty === "RSA");
  }
  if (!matchingKey) {
    throw new Error("No matching Google signing key found for ID token.");
  }
  const publicKey = crypto6.createPublicKey({
    key: matchingKey,
    format: "jwk"
  });
  const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, "utf-8");
  const signature = Buffer.from(signatureB64, "base64url");
  const isSignatureValid = crypto6.verify("RSA-SHA256", signingInput, publicKey, signature);
  if (!isSignatureValid) {
    throw new Error("Google ID token signature verification failed.");
  }
  const iss = typeof payload.iss === "string" ? payload.iss : "";
  if (!VALID_GOOGLE_ISSUERS.has(iss)) {
    throw new Error("Google ID token issuer is invalid.");
  }
  const aud = payload.aud;
  const audValid = typeof aud === "string" ? aud === expectedClientId : Array.isArray(aud) && aud.includes(expectedClientId);
  if (!audValid) {
    throw new Error("Google ID token audience mismatch.");
  }
  const nowSec = Math.floor(Date.now() / 1e3);
  const exp = typeof payload.exp === "number" ? payload.exp : 0;
  if (!exp || exp + CLOCK_SKEW_SECONDS < nowSec) {
    throw new Error("Google ID token has expired.");
  }
  const nbf = typeof payload.nbf === "number" ? payload.nbf : null;
  if (nbf !== null && nbf - CLOCK_SKEW_SECONDS > nowSec) {
    throw new Error("Google ID token is not yet valid.");
  }
  const tokenNonce = typeof payload.nonce === "string" ? payload.nonce : "";
  if (!tokenNonce || !expectedNonce || !timingSafeStringEqual(tokenNonce, expectedNonce)) {
    throw new Error("Google ID token nonce mismatch.");
  }
  const sub = typeof payload.sub === "string" ? payload.sub.trim() : "";
  if (!sub || !/^[a-zA-Z0-9._-]{4,128}$/.test(sub)) {
    throw new Error("Google ID token missing valid account subject identifier.");
  }
  const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
  if (!email || !email.includes("@")) {
    throw new Error("Google ID token missing valid email address.");
  }
  const emailVerified = payload.email_verified === true;
  if (!emailVerified) {
    throw new Error("Google account email is not verified.");
  }
  const rawName = typeof payload.name === "string" ? payload.name.trim() : "";
  const name = rawName.slice(0, 120) || email.split("@")[0];
  const rawPicture = typeof payload.picture === "string" ? payload.picture.trim() : "";
  const picture = rawPicture && /^https:\/\/[a-zA-Z0-9.-]+\//.test(rawPicture) ? rawPicture.slice(0, 500) : null;
  return {
    sub,
    email,
    emailVerified,
    name,
    picture
  };
}
async function exchangeGoogleAuthorizationCode(params) {
  const formBody = new URLSearchParams({
    code: params.code,
    client_id: params.clientId,
    client_secret: params.clientSecret,
    redirect_uri: params.redirectUri,
    grant_type: "authorization_code",
    code_verifier: params.codeVerifier
  });
  const tokenRes = await fetch(GOOGLE_TOKEN_ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json"
    },
    body: formBody.toString()
  });
  const tokenData = await tokenRes.json().catch(() => ({}));
  if (!tokenRes.ok || !tokenData.id_token) {
    throw new Error(
      tokenData.error_description || tokenData.error || "Google token exchange failed."
    );
  }
  return { idToken: tokenData.id_token };
}
async function upsertGoogleUser(identity) {
  try {
    const nowIso = (/* @__PURE__ */ new Date()).toISOString();
    return await serverRunTransaction(async (tx) => {
      const existingSnap = await tx.get("users", identity.sub);
      const existingData = existingSnap.exists ? existingSnap.data : void 0;
      const userRecord = {
        id: identity.sub,
        googleSub: identity.sub,
        email: identity.email,
        emailVerified: identity.emailVerified,
        name: identity.name,
        picture: identity.picture,
        provider: "google",
        createdAt: existingData && typeof existingData.createdAt === "string" ? existingData.createdAt : nowIso,
        updatedAt: nowIso,
        lastLoginAt: nowIso
      };
      tx.set("users", identity.sub, userRecord);
      return userRecord;
    });
  } catch (err) {
    throw new UserAuthStorageError(
      "Account database (Cloud Firestore) is unavailable. Could not save user account.",
      err
    );
  }
}
async function createUserSession(user, req, sessionSecret) {
  const sessionId = crypto6.randomBytes(32).toString("base64url");
  const sessionIdHash = hashSessionId(sessionId);
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const expiresAtIso = new Date(now + SESSION_TTL_SECONDS * 1e3).toISOString();
  const rawUa = typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : "";
  const userAgentHash = rawUa ? crypto6.createHash("sha256").update(rawUa).digest("hex").slice(0, 32) : null;
  const sessionRecord = {
    sessionIdHash,
    userSub: user.googleSub,
    email: user.email,
    createdAt: nowIso,
    expiresAt: expiresAtIso,
    lastSeenAt: nowIso,
    revoked: false,
    userAgentHash
  };
  try {
    await serverSetDocumentById("user_sessions", sessionIdHash, sessionRecord);
  } catch (err) {
    throw new UserAuthStorageError(
      "Session database (Cloud Firestore) is unavailable. Could not create user session.",
      err
    );
  }
  return {
    signedCookie: signSessionCookieValue(sessionId, sessionSecret),
    session: sessionRecord
  };
}
async function getAuthenticatedUserFromRequest(req) {
  const cookies = parseCookies(req.headers);
  const rawCookie = cookies[USER_SESSION_COOKIE_NAME];
  if (!rawCookie) {
    return { authenticated: false, user: null, sessionIdHash: null, hadCookie: false };
  }
  const sessionSecret = getSessionSecretOrNull();
  if (!sessionSecret) {
    return { authenticated: false, user: null, sessionIdHash: null, hadCookie: true };
  }
  const sessionId = verifySignedSessionCookieValue(rawCookie, sessionSecret);
  if (!sessionId) {
    return { authenticated: false, user: null, sessionIdHash: null, hadCookie: true };
  }
  const sessionIdHash = hashSessionId(sessionId);
  try {
    const sessionSnap = await serverGetDocumentById("user_sessions", sessionIdHash);
    if (!sessionSnap.exists || !sessionSnap.data) {
      return { authenticated: false, user: null, sessionIdHash: null, hadCookie: true };
    }
    const sessionData = sessionSnap.data;
    if (sessionData.revoked === true || !sessionData.userSub || !sessionData.expiresAt) {
      return { authenticated: false, user: null, sessionIdHash: null, hadCookie: true };
    }
    const expiresMs = Date.parse(sessionData.expiresAt);
    if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
      serverDeleteDocumentById("user_sessions", sessionIdHash).catch(() => {
      });
      return { authenticated: false, user: null, sessionIdHash: null, hadCookie: true };
    }
    const userSnap = await serverGetDocumentById("users", sessionData.userSub);
    if (!userSnap.exists || !userSnap.data) {
      return { authenticated: false, user: null, sessionIdHash: null, hadCookie: true };
    }
    const rawUser = userSnap.data;
    const user = {
      id: String(rawUser.id || sessionData.userSub),
      googleSub: String(rawUser.googleSub || sessionData.userSub),
      email: String(rawUser.email || ""),
      emailVerified: rawUser.emailVerified === true,
      name: String(rawUser.name || ""),
      picture: typeof rawUser.picture === "string" ? rawUser.picture : null,
      provider: "google",
      createdAt: String(rawUser.createdAt || ""),
      updatedAt: String(rawUser.updatedAt || ""),
      lastLoginAt: String(rawUser.lastLoginAt || "")
    };
    return {
      authenticated: true,
      user,
      sessionIdHash,
      hadCookie: true
    };
  } catch {
    return {
      authenticated: false,
      user: null,
      sessionIdHash: null,
      hadCookie: true,
      storageUnavailable: true
    };
  }
}
async function invalidateUserSessionFromRequest(req, res) {
  const cookies = parseCookies(req.headers);
  const rawCookie = cookies[USER_SESSION_COOKIE_NAME];
  const sessionSecret = getSessionSecretOrNull();
  clearUserSessionCookie(req, res);
  if (!rawCookie || !sessionSecret) {
    return { invalidated: false };
  }
  const sessionId = verifySignedSessionCookieValue(rawCookie, sessionSecret);
  if (!sessionId) {
    return { invalidated: false };
  }
  const sessionIdHash = hashSessionId(sessionId);
  try {
    await serverDeleteDocumentById("user_sessions", sessionIdHash);
    return { invalidated: true };
  } catch {
    return { invalidated: false };
  }
}
function buildPopupCallbackHtml(options) {
  const safeError = options.errorCode ? options.errorCode.replace(/[^a-z0-9_]/gi, "") : "";
  const fallbackUrl = options.success ? "/account" : `/?auth_error=${encodeURIComponent(safeError || "auth_failed")}`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="robots" content="noindex, nofollow" />
  <title>Zoyalive Sign-In</title>
</head>
<body style="background:#0d0a14;color:#f4f4f5;font-family:system-ui,-apple-system,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;">
  <p style="font-size:14px;opacity:0.85;">${options.success ? "Sign-in complete. Returning to Zoyalive..." : "Unable to complete sign-in. Returning to Zoyalive..."}</p>
  <script>
    (function () {
      try {
        if (window.opener && !window.opener.closed) {
          window.opener.postMessage(
            {
              type: 'ZOYA_AUTH_COMPLETE',
              success: ${options.success ? "true" : "false"},
              errorCode: ${JSON.stringify(safeError)}
            },
            window.location.origin
          );
          window.close();
          return;
        }
      } catch (e) {}
      window.location.replace(${JSON.stringify(fallbackUrl)});
    })();
  </script>
</body>
</html>`;
}

// server/apiHandler.ts
function applyAdminSecurityHeaders(req, res) {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Vary", "Origin, Cookie");
  const expectedOrigin = resolveRequestOrigin(req).replace(/\/+$/, "");
  const reqOrigin = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
  if (reqOrigin && reqOrigin.replace(/\/+$/, "") === expectedOrigin) {
    res.setHeader("Access-Control-Allow-Origin", reqOrigin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization, x-filename, Accept, X-Requested-With"
    );
  }
}
function buildAdminSessionCookie(req, tokenValue, maxAgeSeconds) {
  const isSecure = isHttpsRequest(req) || Boolean(process.env.VERCEL) || process.env.NODE_ENV === "production";
  const parts = [
    `zoya_admin_token=${tokenValue}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${maxAgeSeconds}`
  ];
  if (isSecure) {
    parts.push("Secure");
  }
  return parts.join("; ");
}
var PUBLIC_RELEASE_CACHE_CONTROL = "public, max-age=30, s-maxage=60, stale-while-revalidate=120";
function sendJson(res, status, data, cacheControl = "no-store, no-cache, must-revalidate") {
  if (res.writableEnded || res.headersSent) {
    return;
  }
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", cacheControl);
  res.end(JSON.stringify(data));
}
function sanitizePublicReleaseForResponse(release, binaryVerified) {
  const {
    storageKey: _storageKey,
    storagePath: _storagePath,
    chunkCount: _chunkCount,
    notificationSentAt: _notificationSentAt,
    notificationMessageId: _notificationMessageId,
    githubReleaseId: _githubReleaseId,
    githubAssetId: _githubAssetId,
    githubTagName: _githubTagName,
    githubDownloadUrl: _githubDownloadUrl,
    storageBackend: _storageBackend,
    ...publicFields
  } = release;
  return {
    ...publicFields,
    binaryVerified
  };
}
var inFlightPublishDraftIds = /* @__PURE__ */ new Set();
function sendError(res, status, message, code) {
  sendJson(res, status, {
    success: false,
    ...code ? { code } : status === 503 ? { code: "STORAGE_UNAVAILABLE" } : {},
    error: message
  });
}
async function parseJsonBody(req) {
  const anyReq = req;
  if (anyReq.body !== void 0 && anyReq.body !== null) {
    if (Buffer.isBuffer(anyReq.body) || anyReq.body instanceof Uint8Array) {
      try {
        const text = Buffer.from(anyReq.body).toString("utf-8").trim();
        return text ? JSON.parse(text) : {};
      } catch {
        throw new Error("Invalid JSON");
      }
    }
    if (typeof anyReq.body === "string") {
      try {
        const trimmed = anyReq.body.trim();
        return trimmed ? JSON.parse(trimmed) : {};
      } catch {
        throw new Error("Invalid JSON");
      }
    }
    if (typeof anyReq.body === "object") {
      return anyReq.body;
    }
  }
  if (anyReq.readableEnded) {
    return {};
  }
  return new Promise((resolve, reject) => {
    let body = "";
    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        try {
          const parsed = body.trim() ? JSON.parse(body) : {};
          resolve(parsed);
        } catch {
          resolve({});
        }
      }
    }, 2500);
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 5 * 1024 * 1024) {
        done = true;
        clearTimeout(timer);
        reject(new Error("Request body too large (max 5MB)"));
      }
    });
    req.on("end", () => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        try {
          const parsed = body.trim() ? JSON.parse(body) : {};
          resolve(parsed);
        } catch {
          reject(new Error("Invalid JSON"));
        }
      }
    });
    req.on("error", (err) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        reject(err);
      }
    });
  });
}
async function readBinaryBody(req) {
  const anyReq = req;
  if (Buffer.isBuffer(anyReq.body)) {
    return anyReq.body;
  }
  if (anyReq.body instanceof Uint8Array) {
    return Buffer.from(anyReq.body);
  }
  if (anyReq.rawBody && Buffer.isBuffer(anyReq.rawBody)) {
    return anyReq.rawBody;
  }
  if (typeof anyReq.body === "string") {
    return Buffer.from(anyReq.body, "binary");
  }
  if (anyReq.readableEnded) {
    return Buffer.alloc(0);
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalSize = 0;
    const MAX_SIZE = 150 * 1024 * 1024;
    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        reject(new Error("Binary upload stream timed out while reading request body."));
      }
    }, 25e3);
    req.on("data", (chunk) => {
      totalSize += chunk.length;
      if (totalSize > MAX_SIZE) {
        done = true;
        clearTimeout(timer);
        reject(new Error("File exceeds maximum allowable size (150MB)"));
        return;
      }
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    req.on("end", () => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve(Buffer.concat(chunks));
      }
    });
    req.on("error", (err) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        reject(err);
      }
    });
  });
}
async function handleApiRequest(req, res, explicitRoute) {
  const url = req.url || "";
  const parsedUrl = new URL(url, "http://localhost:3000");
  const rawReqPath = parsedUrl.pathname.replace(/\/+$/, "") || "/";
  const rewrittenRoute = (parsedUrl.searchParams.get("__route") || "").trim();
  let pathname;
  if (rewrittenRoute) {
    pathname = rewrittenRoute;
  } else if (rawReqPath === "/api/admin/notify" || rawReqPath === "/admin/notify" || parsedUrl.searchParams.get("action") === "notify") {
    pathname = "/api/admin/notify";
  } else if (rawReqPath === "/api/admin/licenses" || rawReqPath === "/admin/licenses" || rawReqPath.startsWith("/api/admin/licenses/") || rawReqPath.startsWith("/admin/licenses/")) {
    pathname = rawReqPath;
  } else if (rawReqPath === "/api/licenses/validate" || rawReqPath === "/licenses/validate") {
    pathname = "/api/licenses/validate";
  } else if (rawReqPath === "/api/licenses/activate" || rawReqPath === "/licenses/activate") {
    pathname = "/api/licenses/activate";
  } else if (rawReqPath === "/api/licenses/verify" || rawReqPath === "/licenses/verify") {
    pathname = "/api/licenses/verify";
  } else if (rawReqPath === "/api/licenses/jwks" || rawReqPath === "/licenses/jwks") {
    pathname = "/api/licenses/jwks";
  } else {
    pathname = explicitRoute || parsedUrl.pathname;
  }
  if (!pathname.startsWith("/api/")) {
    pathname = `/api${pathname.startsWith("/") ? pathname : "/" + pathname}`;
  }
  pathname = pathname.replace(/\/+$/, "") || "/";
  const method = req.method?.toUpperCase() || "GET";
  const isUserAuthOrAccountRoute = pathname.startsWith("/api/auth/") || pathname.startsWith("/api/account/");
  const isAdminRoute = pathname.startsWith("/api/admin/");
  if (isUserAuthOrAccountRoute) {
    applyAuthSecurityHeaders(req, res);
    if (method === "OPTIONS") {
      res.statusCode = 204;
      res.end();
      return true;
    }
  } else if (isAdminRoute) {
    applyAdminSecurityHeaders(req, res);
    if (method === "OPTIONS") {
      res.statusCode = 204;
      res.end();
      return true;
    }
  } else {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, x-filename, Accept, X-Requested-With");
    if (method === "OPTIONS") {
      res.statusCode = 204;
      res.end();
      return true;
    }
  }
  try {
    if (isUserAuthOrAccountRoute) {
      if (pathname === "/api/auth/google/start") {
        if (method !== "GET") {
          sendError(res, 405, `Method ${method} Not Allowed. Expected GET.`);
          return true;
        }
        const startLimit = checkRateLimit(req, {
          namespace: "google_oauth_start",
          maxRequests: 30,
          windowMs: 6e4
        });
        applyRateLimitHeaders(res, startLimit);
        if (!startLimit.allowed) {
          sendError(res, 429, `Too many sign-in attempts. Please wait ${startLimit.retryAfterSeconds}s.`, "RATE_LIMITED");
          return true;
        }
        const rawMode = (parsedUrl.searchParams.get("mode") || "redirect").trim().toLowerCase();
        const mode = rawMode === "popup" ? "popup" : "redirect";
        const formatJson = parsedUrl.searchParams.get("format") === "json";
        try {
          const { authorizationUrl, sealedTxCookie } = createGoogleAuthorizationStart(req, mode);
          setOAuthTxCookie(req, res, sealedTxCookie, mode);
          if (formatJson) {
            sendJson(res, 200, {
              success: true,
              mode,
              authorizationUrl
            });
            return true;
          }
          res.statusCode = 302;
          res.setHeader("Location", authorizationUrl);
          res.end();
          return true;
        } catch (err) {
          if (err instanceof UserAuthConfigError) {
            if (formatJson) {
              sendError(res, 503, err.message, err.code);
              return true;
            }
            res.statusCode = 302;
            res.setHeader("Location", "/?auth_error=oauth_not_configured");
            res.end();
            return true;
          }
          throw err;
        }
      }
      if (pathname === "/api/auth/google/callback") {
        if (method !== "GET") {
          sendError(res, 405, `Method ${method} Not Allowed. Expected GET.`);
          return true;
        }
        const callbackLimit = checkRateLimit(req, {
          namespace: "google_oauth_callback",
          maxRequests: 30,
          windowMs: 6e4
        });
        applyRateLimitHeaders(res, callbackLimit);
        if (!callbackLimit.allowed) {
          sendError(res, 429, "Too many authentication callbacks. Please try again shortly.", "RATE_LIMITED");
          return true;
        }
        clearOAuthTxCookie(req, res);
        const respondCallbackResult = (mode2, success, errorCode) => {
          if (mode2 === "popup") {
            res.statusCode = 200;
            res.setHeader("Content-Type", "text/html; charset=utf-8");
            res.end(buildPopupCallbackHtml({ success, errorCode }));
            return;
          }
          res.statusCode = 302;
          res.setHeader(
            "Location",
            success ? "/account" : `/?auth_error=${encodeURIComponent(errorCode || "auth_failed")}`
          );
          res.end();
        };
        let config;
        try {
          config = getGoogleOAuthConfig();
        } catch {
          respondCallbackResult("redirect", false, "oauth_not_configured");
          return true;
        }
        const cookies = parseCookies(req.headers);
        const rawTxCookie = (cookies[OAUTH_TX_COOKIE_NAME] || "").trim();
        const tx = rawTxCookie ? unsealOAuthTransaction(rawTxCookie, config.sessionSecret) : null;
        const mode = tx?.mode === "popup" ? "popup" : "redirect";
        const oauthError = (parsedUrl.searchParams.get("error") || "").trim();
        if (oauthError) {
          const safeCode = oauthError === "access_denied" ? "access_denied" : "google_error";
          respondCallbackResult(mode, false, safeCode);
          return true;
        }
        const code = (parsedUrl.searchParams.get("code") || "").trim();
        const returnedState = (parsedUrl.searchParams.get("state") || "").trim();
        if (!rawTxCookie) {
          const existingAuth = await getAuthenticatedUserFromRequest(req);
          if (existingAuth.authenticated && existingAuth.user) {
            respondCallbackResult(mode, true);
            return true;
          }
          respondCallbackResult(mode, false, "invalid_state");
          return true;
        }
        if (!tx || !code || !returnedState || !timingSafeStringEqual(tx.state, returnedState)) {
          respondCallbackResult(mode, false, "invalid_state");
          return true;
        }
        try {
          const { idToken } = await exchangeGoogleAuthorizationCode({
            code,
            codeVerifier: tx.codeVerifier,
            redirectUri: tx.redirectUri,
            clientId: config.clientId,
            clientSecret: config.clientSecret
          });
          const verifiedIdentity = await verifyGoogleIdToken(
            idToken,
            config.clientId,
            tx.nonce
          );
          const savedUser = await upsertGoogleUser(verifiedIdentity);
          const { signedCookie } = await createUserSession(savedUser, req, config.sessionSecret);
          setUserSessionCookie(req, res, signedCookie);
          respondCallbackResult(mode, true);
          return true;
        } catch (err) {
          console.error("Google OAuth callback failed:", err instanceof Error ? err.message : err);
          const errCode = err instanceof UserAuthStorageError ? "storage_unavailable" : "verification_failed";
          respondCallbackResult(mode, false, errCode);
          return true;
        }
      }
      if (pathname === "/api/auth/session") {
        if (method !== "GET") {
          sendError(res, 405, `Method ${method} Not Allowed. Expected GET.`);
          return true;
        }
        const oauthStatus = getGoogleOAuthConfigStatus();
        const authResult = await getAuthenticatedUserFromRequest(req);
        if (!authResult.authenticated || !authResult.user) {
          if (authResult.hadCookie && !authResult.storageUnavailable) {
            clearUserSessionCookie(req, res);
          }
          sendJson(res, 200, {
            authenticated: false,
            user: null,
            oauthConfigured: oauthStatus.configured
          });
          return true;
        }
        sendJson(res, 200, {
          authenticated: true,
          oauthConfigured: oauthStatus.configured,
          user: {
            id: authResult.user.id,
            email: authResult.user.email,
            emailVerified: authResult.user.emailVerified,
            name: authResult.user.name,
            picture: authResult.user.picture,
            provider: authResult.user.provider,
            createdAt: authResult.user.createdAt,
            lastLoginAt: authResult.user.lastLoginAt
          }
        });
        return true;
      }
      if (pathname === "/api/auth/logout") {
        if (method !== "POST") {
          sendError(res, 405, `Method ${method} Not Allowed. Expected POST.`);
          return true;
        }
        if (!verifySameOriginRequest(req)) {
          sendError(res, 403, "Cross-origin logout requests are not permitted.", "CSRF_ORIGIN_MISMATCH");
          return true;
        }
        await invalidateUserSessionFromRequest(req, res);
        sendJson(res, 200, {
          success: true,
          message: "Signed out successfully."
        });
        return true;
      }
      if (pathname === "/api/account/dashboard") {
        if (method !== "GET") {
          sendError(res, 405, `Method ${method} Not Allowed. Expected GET.`);
          return true;
        }
        const authResult = await getAuthenticatedUserFromRequest(req);
        if (!authResult.authenticated || !authResult.user) {
          if (authResult.hadCookie && !authResult.storageUnavailable) {
            clearUserSessionCookie(req, res);
          }
          sendError(res, 401, "Authentication required to access your Zoyalive account.", "UNAUTHENTICATED");
          return true;
        }
        const licenseSummary = await getUserOwnedLicenseSummary({
          googleSub: authResult.user.googleSub,
          email: authResult.user.email,
          emailVerified: authResult.user.emailVerified
        });
        sendJson(res, 200, {
          success: true,
          user: {
            id: authResult.user.id,
            email: authResult.user.email,
            emailVerified: authResult.user.emailVerified,
            name: authResult.user.name,
            picture: authResult.user.picture,
            provider: authResult.user.provider,
            createdAt: authResult.user.createdAt,
            lastLoginAt: authResult.user.lastLoginAt
          },
          licenseSummary
        });
        return true;
      }
      if (pathname === "/api/account/license/reveal") {
        if (method !== "POST") {
          sendError(res, 405, `Method ${method} Not Allowed. Expected POST.`);
          return true;
        }
        if (!verifySameOriginRequest(req)) {
          sendError(res, 403, "Cross-origin requests are not permitted.", "CSRF_ORIGIN_MISMATCH");
          return true;
        }
        const revealLimit = checkRateLimit(req, {
          namespace: "account_license_reveal",
          maxRequests: 15,
          windowMs: 6e4
        });
        applyRateLimitHeaders(res, revealLimit);
        if (!revealLimit.allowed) {
          sendError(res, 429, `Too many requests. Please wait ${revealLimit.retryAfterSeconds}s.`, "RATE_LIMITED");
          return true;
        }
        const authResult = await getAuthenticatedUserFromRequest(req);
        if (!authResult.authenticated || !authResult.user) {
          if (authResult.hadCookie && !authResult.storageUnavailable) {
            clearUserSessionCookie(req, res);
          }
          sendError(res, 401, "Authentication required.", "UNAUTHENTICATED");
          return true;
        }
        let body = {};
        try {
          body = await parseJsonBody(req);
        } catch (err) {
          sendError(res, 400, err instanceof Error ? err.message : "Invalid JSON body.");
          return true;
        }
        const licenseId = typeof body.licenseId === "string" ? body.licenseId.trim() : "";
        if (!licenseId) {
          sendError(res, 400, "License ID is required.");
          return true;
        }
        const revealed = await revealLicenseKeyForUser(licenseId, {
          googleSub: authResult.user.googleSub,
          email: authResult.user.email,
          emailVerified: authResult.user.emailVerified
        });
        if (!revealed.success) {
          sendError(res, revealed.status, revealed.error || "Unable to reveal license key.", revealed.code);
          return true;
        }
        sendJson(res, 200, {
          success: true,
          licenseKey: revealed.licenseKey
        });
        return true;
      }
      if (pathname === "/api/account/license/unbind") {
        if (method !== "POST") {
          sendError(res, 405, `Method ${method} Not Allowed. Expected POST.`);
          return true;
        }
        if (!verifySameOriginRequest(req)) {
          sendError(res, 403, "Cross-origin requests are not permitted.", "CSRF_ORIGIN_MISMATCH");
          return true;
        }
        const unbindLimit = checkRateLimit(req, {
          namespace: "account_license_unbind",
          maxRequests: 10,
          windowMs: 6e4
        });
        applyRateLimitHeaders(res, unbindLimit);
        if (!unbindLimit.allowed) {
          sendError(res, 429, `Too many requests. Please wait ${unbindLimit.retryAfterSeconds}s.`, "RATE_LIMITED");
          return true;
        }
        const authResult = await getAuthenticatedUserFromRequest(req);
        if (!authResult.authenticated || !authResult.user) {
          if (authResult.hadCookie && !authResult.storageUnavailable) {
            clearUserSessionCookie(req, res);
          }
          sendError(res, 401, "Authentication required.", "UNAUTHENTICATED");
          return true;
        }
        let body = {};
        try {
          body = await parseJsonBody(req);
        } catch (err) {
          sendError(res, 400, err instanceof Error ? err.message : "Invalid JSON body.");
          return true;
        }
        if (body && (body.deviceId !== void 0 || body.deviceInfo !== void 0 || body.linkedDevice !== void 0 || body.deviceModel !== void 0)) {
          sendError(
            res,
            400,
            "Client-supplied device identifiers are not accepted. The bound device identity is derived strictly from the trusted server license record.",
            "INVALID_REQUEST"
          );
          return true;
        }
        let requestedLicenseId;
        if (body && body.licenseId !== void 0 && body.licenseId !== null) {
          if (typeof body.licenseId !== "string" || !body.licenseId.trim()) {
            sendError(res, 400, "Invalid licenseId.", "INVALID_REQUEST");
            return true;
          }
          requestedLicenseId = body.licenseId.trim();
        }
        const unbindResult = await unbindLicenseDeviceForUser(requestedLicenseId, {
          googleSub: authResult.user.googleSub,
          email: authResult.user.email,
          emailVerified: authResult.user.emailVerified
        });
        if (!unbindResult.success) {
          sendJson(res, unbindResult.status, {
            success: false,
            error: unbindResult.error || "Unable to unlink Android device.",
            code: unbindResult.code,
            ...unbindResult.nextUnbindAvailableAt ? { nextUnbindAvailableAt: unbindResult.nextUnbindAvailableAt } : {}
          });
          return true;
        }
        sendJson(res, 200, {
          success: true,
          message: unbindResult.message,
          licenseSummary: unbindResult.licenseSummary
        });
        return true;
      }
      if (pathname === "/api/account/license/logout") {
        if (method !== "POST") {
          sendError(res, 405, `Method ${method} Not Allowed. Expected POST.`);
          return true;
        }
        if (!verifySameOriginRequest(req)) {
          sendError(res, 403, "Cross-origin requests are not permitted.", "CSRF_ORIGIN_MISMATCH");
          return true;
        }
        const logoutLimit = checkRateLimit(req, {
          namespace: "account_license_logout",
          maxRequests: 15,
          windowMs: 6e4
        });
        applyRateLimitHeaders(res, logoutLimit);
        if (!logoutLimit.allowed) {
          sendError(res, 429, `Too many requests. Please wait ${logoutLimit.retryAfterSeconds}s.`, "RATE_LIMITED");
          return true;
        }
        const authResult = await getAuthenticatedUserFromRequest(req);
        if (!authResult.authenticated || !authResult.user) {
          if (authResult.hadCookie && !authResult.storageUnavailable) {
            clearUserSessionCookie(req, res);
          }
          sendError(res, 401, "Authentication required.", "UNAUTHENTICATED");
          return true;
        }
        let body = {};
        try {
          body = await parseJsonBody(req);
        } catch (err) {
          sendError(res, 400, err instanceof Error ? err.message : "Invalid JSON body.");
          return true;
        }
        const licenseId = typeof body.licenseId === "string" ? body.licenseId.trim() : "";
        if (!licenseId) {
          sendError(res, 400, "License ID is required.");
          return true;
        }
        const loggedOut = await logoutLicenseForUser(licenseId, {
          googleSub: authResult.user.googleSub,
          email: authResult.user.email,
          emailVerified: authResult.user.emailVerified
        });
        if (!loggedOut.success) {
          sendError(res, loggedOut.status, loggedOut.error || "Unable to log out license.", loggedOut.code);
          return true;
        }
        await invalidateUserSessionFromRequest(req, res);
        sendJson(res, 200, {
          success: true,
          loggedOut: true,
          deviceBindingPreserved: true,
          message: loggedOut.message || "License logged out of your website session. Your Android device binding remains active."
        });
        return true;
      }
      sendError(res, 404, `Endpoint ${method} ${pathname} not found.`);
      return true;
    }
    if (pathname === "/api/releases/latest" && method === "GET") {
      const latest = await getLatestPublishedRelease();
      if (!latest) {
        sendJson(
          res,
          200,
          {
            published: false,
            message: "No official APK release has been published yet."
          },
          PUBLIC_RELEASE_CACHE_CONTROL
        );
        return true;
      }
      const binaryVerified = await resolveReleaseBinaryVerified(latest);
      sendJson(
        res,
        200,
        {
          published: true,
          release: sanitizePublicReleaseForResponse(latest, binaryVerified)
        },
        PUBLIC_RELEASE_CACHE_CONTROL
      );
      return true;
    }
    if (pathname === "/api/releases/manifest" && method === "GET") {
      const latest = await getLatestPublishedRelease();
      if (!latest) {
        sendJson(
          res,
          404,
          {
            error: "No published releases found"
          },
          PUBLIC_RELEASE_CACHE_CONTROL
        );
        return true;
      }
      const manifest = {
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
          releaseNotes: latest.releaseNotes
        },
        publishedAt: latest.publishedAt || latest.createdAt
      };
      sendJson(res, 200, manifest, PUBLIC_RELEASE_CACHE_CONTROL);
      return true;
    }
    if (pathname === "/api/releases/download" && (method === "GET" || method === "HEAD")) {
      const releaseId = parsedUrl.searchParams.get("id");
      let targetRelease = null;
      if (releaseId) {
        targetRelease = await getReleaseById(releaseId);
      } else {
        targetRelease = await getLatestPublishedRelease();
      }
      if (!targetRelease || !targetRelease.isPublished) {
        sendError(res, 404, "Release not found.");
        return true;
      }
      const githubDownloadUrl = typeof targetRelease.githubDownloadUrl === "string" ? targetRelease.githubDownloadUrl.trim() : "";
      if (githubDownloadUrl.startsWith("https://")) {
        const redirectLocation = await resolveGitHubAssetRedirectUrl(
          githubDownloadUrl,
          method === "HEAD" ? "HEAD" : "GET"
        );
        res.statusCode = 302;
        res.setHeader("Location", redirectLocation);
        res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.end();
        return true;
      }
      const apkBuffer = await getApkBuffer(
        targetRelease.storageKey,
        targetRelease.storagePath,
        targetRelease.chunkCount
      );
      if (!apkBuffer || !isValidApkHeader(apkBuffer)) {
        sendError(
          res,
          404,
          "APK file binary missing from persistent cloud storage. Please re-upload and publish the APK in the Admin Portal."
        );
        return true;
      }
      const cleanVersion = (targetRelease.versionName || "latest").trim().replace(/[^a-zA-Z0-9._-]/g, "-");
      const outputFilename = `zoya-assistant-${cleanVersion}.apk`;
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/vnd.android.package-archive");
      res.setHeader("Content-Disposition", `attachment; filename="${outputFilename}"`);
      res.setHeader("Content-Length", String(apkBuffer.length));
      res.setHeader("Cache-Control", "public, max-age=3600");
      res.setHeader("X-Content-Type-Options", "nosniff");
      if (method === "HEAD") {
        res.end();
        return true;
      }
      res.end(apkBuffer);
      return true;
    }
    if (pathname === "/api/devices/register") {
      if (method !== "POST") {
        sendError(res, 405, `Method ${method} Not Allowed. Expected POST.`);
        return true;
      }
      let body = {};
      try {
        body = await parseJsonBody(req);
      } catch (err) {
        sendError(res, 400, err instanceof Error ? err.message : "Invalid JSON body.");
        return true;
      }
      if (!body.token || typeof body.token !== "string" || body.token.trim().length < 20) {
        sendError(res, 400, "Valid FCM registration token is required.");
        return true;
      }
      const { deviceId } = await registerFcmDeviceToken({
        token: body.token,
        platform: body.platform || "android",
        applicationId: body.applicationId || "com.riyajul.zoya",
        appVersion: body.appVersion,
        versionCode: body.versionCode
      });
      sendJson(res, 200, {
        success: true,
        deviceId,
        message: "Android device registered for Zoya release notifications."
      });
      return true;
    }
    if (pathname === "/api/licenses/activate") {
      if (method !== "POST") {
        sendError(res, 405, `Method ${method} Not Allowed. Expected POST.`);
        return true;
      }
      const rateLimit = checkRateLimit(req, {
        namespace: "license_activate",
        maxRequests: 20,
        windowMs: 6e4
      });
      applyRateLimitHeaders(res, rateLimit);
      if (!rateLimit.allowed) {
        sendJson(res, 429, {
          success: false,
          valid: false,
          status: "rate_limited",
          code: "RATE_LIMITED",
          error: `Too many license activation requests. Please wait ${rateLimit.retryAfterSeconds}s and try again.`
        });
        return true;
      }
      let body = {};
      try {
        body = await parseJsonBody(req);
      } catch (err) {
        sendJson(res, 400, {
          success: false,
          valid: false,
          status: "malformed",
          code: "MALFORMED_KEY",
          error: err instanceof Error ? err.message : "Invalid JSON body."
        });
        return true;
      }
      const result = await activateLicenseForAndroid(body);
      const { httpStatus, ...payload } = result;
      sendJson(res, httpStatus, {
        success: result.valid,
        ...payload
      });
      return true;
    }
    if (pathname === "/api/licenses/verify") {
      if (method !== "POST") {
        sendError(res, 405, `Method ${method} Not Allowed. Expected POST.`);
        return true;
      }
      const rateLimit = checkRateLimit(req, {
        namespace: "license_verify",
        maxRequests: 30,
        windowMs: 6e4
      });
      applyRateLimitHeaders(res, rateLimit);
      if (!rateLimit.allowed) {
        sendJson(res, 429, {
          success: false,
          valid: false,
          status: "rate_limited",
          code: "RATE_LIMITED",
          error: `Too many license verification requests. Please wait ${rateLimit.retryAfterSeconds}s and try again.`
        });
        return true;
      }
      let body = {};
      try {
        body = await parseJsonBody(req);
      } catch (err) {
        sendJson(res, 400, {
          success: false,
          valid: false,
          status: "malformed",
          code: "MALFORMED_KEY",
          error: err instanceof Error ? err.message : "Invalid JSON body."
        });
        return true;
      }
      const result = await verifyLicenseForAndroid(body);
      const { httpStatus, ...payload } = result;
      sendJson(res, httpStatus, {
        success: result.valid,
        ...payload
      });
      return true;
    }
    if (pathname === "/api/licenses/validate") {
      if (method !== "POST") {
        sendError(res, 405, `Method ${method} Not Allowed. Expected POST.`);
        return true;
      }
      const rateLimit = checkRateLimit(req, {
        namespace: "license_validate",
        maxRequests: 20,
        windowMs: 6e4
      });
      applyRateLimitHeaders(res, rateLimit);
      if (!rateLimit.allowed) {
        sendJson(res, 429, {
          success: false,
          valid: false,
          status: "rate_limited",
          code: "RATE_LIMITED",
          error: `Too many license validation requests. Please wait ${rateLimit.retryAfterSeconds}s and try again.`
        });
        return true;
      }
      let body = {};
      try {
        body = await parseJsonBody(req);
      } catch (err) {
        sendJson(res, 400, {
          success: false,
          valid: false,
          status: "malformed",
          code: "MALFORMED_KEY",
          error: err instanceof Error ? err.message : "Invalid JSON body."
        });
        return true;
      }
      const result = await validateLicenseForAndroid(body);
      const { httpStatus, ...payload } = result;
      sendJson(res, httpStatus, {
        success: result.valid,
        ...payload
      });
      return true;
    }
    if (pathname === "/api/licenses/fcm/register") {
      if (method !== "POST") {
        sendError(res, 405, `Method ${method} Not Allowed. Expected POST.`);
        return true;
      }
      const rateLimit = checkRateLimit(req, {
        namespace: "license_fcm_register",
        maxRequests: 20,
        windowMs: 6e4
      });
      applyRateLimitHeaders(res, rateLimit);
      if (!rateLimit.allowed) {
        sendJson(res, 429, {
          success: false,
          code: "RATE_LIMITED",
          error: `Too many FCM registration requests. Please wait ${rateLimit.retryAfterSeconds}s and try again.`
        });
        return true;
      }
      let body = {};
      try {
        body = await parseJsonBody(req);
      } catch (err) {
        sendJson(res, 400, {
          success: false,
          code: "MALFORMED_KEY",
          error: err instanceof Error ? err.message : "Invalid JSON body."
        });
        return true;
      }
      const result = await registerLicenseDeviceFcmToken(body);
      const { httpStatus, ...payload } = result;
      sendJson(res, httpStatus, payload);
      return true;
    }
    if (pathname === "/api/licenses/jwks") {
      if (method !== "GET") {
        sendError(res, 405, `Method ${method} Not Allowed. Expected GET.`);
        return true;
      }
      const rateLimit = checkRateLimit(req, {
        namespace: "license_jwks",
        maxRequests: 60,
        windowMs: 6e4
      });
      applyRateLimitHeaders(res, rateLimit);
      if (!rateLimit.allowed) {
        sendJson(res, 429, {
          success: false,
          code: "RATE_LIMITED",
          error: `Too many JWKS requests. Please wait ${rateLimit.retryAfterSeconds}s and try again.`
        });
        return true;
      }
      const jwks = getEntitlementPublicJwks();
      if (!res.writableEnded && !res.headersSent) {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.setHeader("Cache-Control", "public, max-age=300, stale-while-revalidate=60");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.end(JSON.stringify(jwks));
      }
      return true;
    }
    if (pathname === "/api/admin/login") {
      if (method !== "POST") {
        sendError(res, 405, `Method ${method} Not Allowed. Expected POST.`);
        return true;
      }
      const loginRateLimit = checkRateLimit(req, {
        namespace: "admin_login",
        maxRequests: 10,
        windowMs: 6e4
      });
      applyRateLimitHeaders(res, loginRateLimit);
      if (!loginRateLimit.allowed) {
        sendJson(res, 429, {
          success: false,
          code: "RATE_LIMITED",
          error: `Too many login attempts. Please wait ${loginRateLimit.retryAfterSeconds}s before trying again.`
        });
        return true;
      }
      getAdminPin();
      getJwtSecret();
      let body = {};
      try {
        body = await parseJsonBody(req);
      } catch (err) {
        sendError(res, 400, err instanceof Error ? err.message : "Invalid JSON body.");
        return true;
      }
      const pin = body && body.pin !== void 0 && body.pin !== null ? String(body.pin).trim() : "";
      const email = body && typeof body.email === "string" ? body.email.trim() : "";
      const password = body && typeof body.password === "string" ? body.password : "";
      let user = null;
      if (pin.length > 0) {
        user = authenticateAdminPin(pin);
      } else if (email || password) {
        user = authenticateAdmin(email, password);
      } else {
        sendError(res, 400, "Administrator PIN is required.");
        return true;
      }
      if (!user) {
        sendError(res, 401, "Invalid administrator PIN.");
        return true;
      }
      const token = createToken(user);
      res.setHeader("Set-Cookie", buildAdminSessionCookie(req, token, 7200));
      sendJson(res, 200, {
        success: true,
        token,
        user: { email: user.email, name: user.name, role: user.role }
      });
      return true;
    }
    if (pathname === "/api/admin/session") {
      if (method !== "GET") {
        sendError(res, 405, `Method ${method} Not Allowed. Expected GET.`);
        return true;
      }
      const token = extractAuthToken(req.headers);
      const user = verifyToken(token);
      if (!user) {
        sendJson(res, 200, { authenticated: false });
        return true;
      }
      sendJson(res, 200, {
        authenticated: true,
        token,
        user: { email: user.email, name: user.name, role: user.role }
      });
      return true;
    }
    if (pathname === "/api/admin/logout" && method === "POST") {
      if (!verifySameOriginRequest(req)) {
        sendError(res, 403, "Cross-origin logout requests are not permitted.", "CSRF_ORIGIN_MISMATCH");
        return true;
      }
      res.setHeader("Set-Cookie", buildAdminSessionCookie(req, "", 0));
      sendJson(res, 200, { success: true, message: "Logged out successfully." });
      return true;
    }
    if (pathname.startsWith("/api/admin/")) {
      const { token, source: tokenSource } = extractAuthTokenDetails(req.headers);
      const user = verifyToken(token);
      if (!user) {
        sendError(res, 401, "Unauthorized: Admin authentication token is required or expired.");
        return true;
      }
      const isMutatingMethod = method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE";
      if (isMutatingMethod && tokenSource === "cookie" && !verifySameOriginRequest(req)) {
        sendError(
          res,
          403,
          "Cross-origin cookie-authenticated admin requests are not permitted.",
          "CSRF_ORIGIN_MISMATCH"
        );
        return true;
      }
      if (method === "GET" && (pathname === "/api/admin/github-test" || pathname === "/api/admin/releases/github-test" || pathname === "/api/admin/releases" && parsedUrl.searchParams.get("action") === "github-test")) {
        const result = await verifyGitHubReleasesConnectionReadOnly();
        sendJson(
          res,
          200,
          result,
          "no-store, no-cache, must-revalidate, private"
        );
        return true;
      }
      if (pathname === "/api/admin/releases" && method === "GET") {
        const [releases, fcmStatus] = await Promise.all([
          getAllReleases(),
          getFcmStatus()
        ]);
        releases.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
        const enriched = await Promise.all(
          releases.map(async (r) => ({
            ...r,
            binaryVerified: await resolveReleaseBinaryVerified(r)
          }))
        );
        sendJson(
          res,
          200,
          { success: true, releases: enriched, fcmStatus },
          "no-store, no-cache, must-revalidate, private"
        );
        return true;
      }
      if (pathname === "/api/admin/upload" && method === "GET") {
        const phase = parsedUrl.searchParams.get("phase");
        if (phase === "status") {
          const storageKey = (parsedUrl.searchParams.get("storageKey") || "").trim();
          const totalChunks = Number(parsedUrl.searchParams.get("totalChunks"));
          if (!storageKey || !Number.isInteger(totalChunks) || totalChunks <= 0) {
            sendError(res, 400, "Invalid status parameters for APK chunk inspection.");
            return true;
          }
          const uploadedChunks = await getUploadedChunkIndices(storageKey, totalChunks);
          sendJson(res, 200, {
            success: true,
            storageKey,
            totalChunks,
            uploadedChunks
          });
          return true;
        }
      }
      if (pathname === "/api/admin/upload" && method === "POST") {
        const phase = parsedUrl.searchParams.get("phase");
        if (phase === "chunk") {
          const storageKey = (parsedUrl.searchParams.get("storageKey") || "").trim();
          const index = Number(parsedUrl.searchParams.get("index"));
          const totalChunks = Number(parsedUrl.searchParams.get("totalChunks"));
          const expectedSizeParam = parsedUrl.searchParams.get("expectedSize");
          const expectedSize = expectedSizeParam !== null && expectedSizeParam.trim() !== "" ? Number(expectedSizeParam) : void 0;
          const expectedChunkSha256 = (parsedUrl.searchParams.get("chunkSha256") || (typeof req.headers["x-chunk-sha256"] === "string" ? req.headers["x-chunk-sha256"] : "") || "").trim();
          if (!storageKey || !Number.isInteger(index) || index < 0 || !Number.isInteger(totalChunks) || totalChunks <= 0 || index >= totalChunks) {
            sendError(res, 400, `Invalid chunk parameters (index=${index}, totalChunks=${totalChunks}).`);
            return true;
          }
          if (expectedSize !== void 0 && (!Number.isInteger(expectedSize) || expectedSize <= 0 || expectedSize > APK_CHUNK_SIZE)) {
            sendError(
              res,
              400,
              `Invalid expectedSize (${expectedSizeParam}) for chunk ${index + 1}/${totalChunks}. Maximum chunk size is ${APK_CHUNK_SIZE} bytes.`
            );
            return true;
          }
          let chunkBuffer;
          try {
            chunkBuffer = await readBinaryBody(req);
          } catch (streamErr) {
            sendError(
              res,
              408,
              streamErr instanceof Error ? `Chunk ${index + 1}/${totalChunks} read error: ${streamErr.message}` : `Chunk ${index + 1}/${totalChunks} binary stream failed.`
            );
            return true;
          }
          if (!chunkBuffer || chunkBuffer.length === 0) {
            sendError(res, 400, `Empty chunk payload received for chunk ${index + 1}/${totalChunks}.`);
            return true;
          }
          try {
            await storeApkChunk(
              storageKey,
              index,
              totalChunks,
              chunkBuffer,
              expectedSize,
              expectedChunkSha256 || void 0
            );
          } catch (storeErr) {
            sendError(
              res,
              400,
              storeErr instanceof Error ? storeErr.message : `Failed to store chunk ${index + 1}/${totalChunks}.`
            );
            return true;
          }
          sendJson(res, 200, {
            success: true,
            index,
            totalChunks,
            size: chunkBuffer.length
          });
          return true;
        }
        if (phase === "finalize") {
          const body = await parseJsonBody(req);
          const storageKey = (body.storageKey || "").trim();
          const fileName = path2.basename(body.fileName || "zoya-assistant.apk");
          const totalChunks = Number(body.totalChunks) || 0;
          const expectedFileSize = Number(body.fileSize) || 0;
          const clientSha256 = (body.sha256 || "").trim().toLowerCase();
          if (!storageKey || !fileName.toLowerCase().endsWith(".apk") || !Number.isInteger(totalChunks) || totalChunks <= 0) {
            sendError(res, 400, "Invalid finalize parameters for APK upload.");
            return true;
          }
          if (expectedFileSize > 0 && Math.ceil(expectedFileSize / APK_CHUNK_SIZE) !== totalChunks) {
            sendError(
              res,
              400,
              `Chunk count mismatch: fileSize (${expectedFileSize} bytes) requires ${Math.ceil(expectedFileSize / APK_CHUNK_SIZE)} chunks of 512 KB, but totalChunks=${totalChunks} was specified.`
            );
            return true;
          }
          const verification = await verifyAndAssembleStoredChunks(
            storageKey,
            totalChunks,
            expectedFileSize > 0 ? expectedFileSize : void 0
          );
          if (!verification.verified || !verification.apkBuffer) {
            sendJson(res, 400, {
              success: false,
              error: verification.reason || "APK chunks failed verification in persistent cloud storage.",
              code: "INCOMPLETE_OR_CORRUPTED_CHUNKS",
              missingChunks: verification.missingChunks,
              corruptedChunks: verification.corruptedChunks,
              actualTotalSize: verification.actualTotalSize
            });
            return true;
          }
          const apkBuffer = verification.apkBuffer;
          if (!isValidApkHeader(apkBuffer)) {
            await deleteStoredChunks(storageKey, totalChunks);
            sendError(
              res,
              400,
              "Invalid APK binary: Could not reassemble a valid Android package from uploaded chunks."
            );
            return true;
          }
          const serverSha256 = crypto7.createHash("sha256").update(apkBuffer).digest("hex");
          if (clientSha256 && serverSha256.toLowerCase() !== clientSha256) {
            await deleteStoredChunks(storageKey, totalChunks);
            sendError(
              res,
              400,
              `APK SHA-256 integrity check failed after chunk reassembly (expected ${clientSha256.slice(0, 12)}..., got ${serverSha256.slice(0, 12)}...). Please retry the upload.`
            );
            return true;
          }
          let parsedApk2;
          try {
            parsedApk2 = parseApkBuffer(apkBuffer);
          } catch (err) {
            await deleteStoredChunks(storageKey, totalChunks);
            sendError(
              res,
              400,
              err instanceof Error ? err.message : "Failed to parse AndroidManifest.xml from APK."
            );
            return true;
          }
          if (parsedApk2.packageName !== OFFICIAL_ZOYA_PACKAGE) {
            await deleteStoredChunks(storageKey, totalChunks);
            sendError(
              res,
              400,
              `Invalid Android package name "${parsedApk2.packageName}". Only the official Zoya package ("${OFFICIAL_ZOYA_PACKAGE}") can be uploaded.`
            );
            return true;
          }
          const latestPublished2 = await getLatestPublishedRelease();
          if (latestPublished2 && parsedApk2.versionCode <= latestPublished2.versionCode) {
            await deleteStoredChunks(storageKey, totalChunks);
            sendError(
              res,
              400,
              `Version conflict: Uploaded APK versionCode (${parsedApk2.versionCode}) must be strictly greater than the currently published release (${latestPublished2.versionName}, versionCode ${latestPublished2.versionCode}) to prevent duplicate or downgrade releases.`
            );
            return true;
          }
          const draftId2 = `rel_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
          const downloadUrl2 = `/api/releases/download?id=${draftId2}`;
          const nowIso2 = (/* @__PURE__ */ new Date()).toISOString();
          const newDraft2 = {
            id: draftId2,
            versionName: parsedApk2.versionName,
            versionCode: parsedApk2.versionCode,
            applicationId: parsedApk2.packageName,
            fileName,
            fileSize: parsedApk2.fileSize,
            fileSizeFormatted: parsedApk2.fileSizeFormatted,
            sha256: serverSha256,
            storageKey,
            storagePath: `apk_chunks/${storageKey}`,
            chunkCount: totalChunks,
            binaryVerified: true,
            downloadUrl: downloadUrl2,
            releaseDate: "",
            releaseNotes: "",
            minAndroidVersion: parsedApk2.minAndroidVersion,
            minSdkVersion: parsedApk2.minSdkVersion,
            targetSdkVersion: parsedApk2.targetSdkVersion,
            targetAndroidVersion: parsedApk2.targetAndroidVersion,
            isPublished: false,
            createdAt: nowIso2,
            updatedAt: nowIso2
          };
          await saveRelease(newDraft2);
          sendJson(res, 201, {
            success: true,
            message: "APK uploaded, inspected, and verified in persistent storage. Ready for release publication.",
            draft: newDraft2
          });
          return true;
        }
        const filenameHeader = req.headers["x-filename"];
        const filename = typeof filenameHeader === "string" ? decodeURIComponent(filenameHeader) : "zoya-assistant.apk";
        if (!filename.toLowerCase().endsWith(".apk")) {
          sendError(res, 400, "Invalid file: Must have a .apk extension.");
          return true;
        }
        const buffer = await readBinaryBody(req);
        if (buffer.length < 64) {
          sendError(res, 400, "File is empty or too small to be a valid APK package.");
          return true;
        }
        let parsedApk;
        try {
          parsedApk = parseApkBuffer(buffer);
        } catch (err) {
          sendError(res, 400, err instanceof Error ? err.message : "Failed to parse AndroidManifest.xml from APK.");
          return true;
        }
        if (parsedApk.packageName !== OFFICIAL_ZOYA_PACKAGE) {
          sendError(
            res,
            400,
            `Invalid Android package name "${parsedApk.packageName}". Only the official Zoya package ("${OFFICIAL_ZOYA_PACKAGE}") can be uploaded.`
          );
          return true;
        }
        const latestPublished = await getLatestPublishedRelease();
        if (latestPublished && parsedApk.versionCode <= latestPublished.versionCode) {
          sendError(
            res,
            400,
            `Version conflict: Uploaded APK versionCode (${parsedApk.versionCode}) must be strictly greater than the currently published release (${latestPublished.versionName}, versionCode ${latestPublished.versionCode}) to prevent duplicate or downgrade releases.`
          );
          return true;
        }
        const stored = await storeApkBuffer(buffer, filename);
        const draftId = `rel_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
        const downloadUrl = `/api/releases/download?id=${draftId}`;
        const nowIso = (/* @__PURE__ */ new Date()).toISOString();
        const newDraft = {
          id: draftId,
          versionName: parsedApk.versionName,
          versionCode: parsedApk.versionCode,
          applicationId: parsedApk.packageName,
          fileName: filename,
          fileSize: stored.fileSize,
          fileSizeFormatted: stored.fileSizeFormatted,
          sha256: stored.sha256,
          storageKey: stored.storageKey,
          storagePath: stored.storagePath,
          chunkCount: stored.chunkCount,
          binaryVerified: true,
          downloadUrl,
          releaseDate: "",
          releaseNotes: "",
          minAndroidVersion: parsedApk.minAndroidVersion,
          minSdkVersion: parsedApk.minSdkVersion,
          targetSdkVersion: parsedApk.targetSdkVersion,
          targetAndroidVersion: parsedApk.targetAndroidVersion,
          isPublished: false,
          createdAt: nowIso,
          updatedAt: nowIso
        };
        await saveRelease(newDraft);
        sendJson(res, 201, {
          success: true,
          message: "APK uploaded, inspected, and verified in persistent storage. Ready for release publication.",
          draft: newDraft
        });
        return true;
      }
      if (pathname === "/api/admin/publish" && method === "POST") {
        const body = await parseJsonBody(req);
        const draftId = typeof body.draftId === "string" ? body.draftId.trim() : "";
        if (!draftId) {
          sendError(res, 400, "Draft ID is required.");
          return true;
        }
        if (inFlightPublishDraftIds.has(draftId)) {
          sendError(
            res,
            409,
            "Release publication is already in progress for this draft. Please wait for the active publish operation to finish.",
            "PUBLISH_IN_PROGRESS"
          );
          return true;
        }
        inFlightPublishDraftIds.add(draftId);
        try {
          const draft = await getReleaseById(draftId);
          if (!draft) {
            sendError(res, 404, "Draft release record not found.");
            return true;
          }
          if (draft.isPublished) {
            sendError(
              res,
              400,
              `Release ${draft.versionName} (versionCode ${draft.versionCode}) is already published.`
            );
            return true;
          }
          const apkBuffer = await getApkBuffer(
            draft.storageKey,
            draft.storagePath,
            draft.chunkCount
          );
          if (!apkBuffer || !isValidApkHeader(apkBuffer)) {
            sendError(
              res,
              400,
              "Cannot publish release: APK binary is missing or corrupted in persistent cloud storage. Please re-upload the APK file."
            );
            return true;
          }
          const actualSha256 = crypto7.createHash("sha256").update(apkBuffer).digest("hex");
          if (draft.sha256 && actualSha256.toLowerCase() !== draft.sha256.trim().toLowerCase()) {
            sendError(
              res,
              400,
              "Cannot publish release: Assembled APK SHA-256 checksum does not match draft SHA-256."
            );
            return true;
          }
          let versionName = (draft.versionName || "").trim();
          let versionCode = Number(draft.versionCode);
          let applicationId = (draft.applicationId || "").trim();
          let minAndroidVersion = draft.minAndroidVersion;
          let minSdkVersion = draft.minSdkVersion ?? null;
          let targetSdkVersion = draft.targetSdkVersion ?? null;
          let targetAndroidVersion = draft.targetAndroidVersion ?? null;
          const fileSize = apkBuffer.length;
          const fileSizeFormatted = formatBytes(apkBuffer.length);
          if (!versionName || !versionCode || !applicationId) {
            try {
              const parsed = parseApkBuffer(apkBuffer);
              versionName = parsed.versionName;
              versionCode = parsed.versionCode;
              applicationId = parsed.packageName;
              minAndroidVersion = parsed.minAndroidVersion;
              minSdkVersion = parsed.minSdkVersion;
              targetSdkVersion = parsed.targetSdkVersion;
              targetAndroidVersion = parsed.targetAndroidVersion;
            } catch (err) {
              sendError(res, 400, err instanceof Error ? err.message : "Invalid APK binary.");
              return true;
            }
          }
          if (applicationId !== OFFICIAL_ZOYA_PACKAGE) {
            sendError(
              res,
              400,
              `Cannot publish release: APK package name "${applicationId}" does not match official Zoya package "${OFFICIAL_ZOYA_PACKAGE}".`
            );
            return true;
          }
          if (!versionName) {
            sendError(res, 400, "Cannot publish release: APK versionName is missing.");
            return true;
          }
          if (!versionCode || isNaN(versionCode) || versionCode <= 0 || !Number.isInteger(versionCode)) {
            sendError(res, 400, "Cannot publish release: APK versionCode must be a positive integer.");
            return true;
          }
          const latestPublished = await getLatestPublishedRelease();
          if (latestPublished && latestPublished.id !== draft.id) {
            if (versionCode <= latestPublished.versionCode) {
              sendError(
                res,
                400,
                `Cannot publish release: APK versionCode (${versionCode}) must be strictly greater than the currently published release (${latestPublished.versionName}, versionCode ${latestPublished.versionCode}) to prevent duplicate or downgrade releases.`
              );
              return true;
            }
          }
          const cleanReleaseNotes = (body.releaseNotes || "").trim();
          let githubUpload;
          try {
            githubUpload = await uploadAndVerifyGitHubDraftReleaseAsset({
              draftId: draft.id,
              versionName,
              versionCode,
              fileName: draft.fileName,
              expectedFileSize: draft.fileSize > 0 ? draft.fileSize : fileSize,
              sha256: actualSha256,
              releaseNotes: cleanReleaseNotes,
              apkBuffer,
              existingGitHubReleaseId: draft.githubReleaseId ?? null
            });
          } catch (ghErr) {
            if (ghErr instanceof GitHubReleasesError) {
              sendError(res, ghErr.status, ghErr.message, ghErr.code);
              return true;
            }
            sendError(
              res,
              502,
              ghErr instanceof Error ? ghErr.message : "Failed to upload APK binary to GitHub Releases."
            );
            return true;
          }
          try {
            await updateReleaseGitHubMetadata(draft.id, {
              githubReleaseId: githubUpload.githubReleaseId,
              githubAssetId: githubUpload.githubAssetId,
              githubTagName: githubUpload.githubTagName,
              githubDownloadUrl: githubUpload.githubDownloadUrl,
              storageBackend: "github"
            });
          } catch {
            sendError(
              res,
              503,
              "Cloud Firestore is temporarily unavailable while recording GitHub release checkpoint. Please retry publishing.",
              "STORAGE_UNAVAILABLE"
            );
            return true;
          }
          try {
            await finalizeGitHubReleasePublication(githubUpload.githubReleaseId);
          } catch (ghPubErr) {
            if (ghPubErr instanceof GitHubReleasesError) {
              sendError(res, ghPubErr.status, ghPubErr.message, ghPubErr.code);
              return true;
            }
            sendError(
              res,
              502,
              ghPubErr instanceof Error ? ghPubErr.message : "Failed to finalize release publication on GitHub Releases."
            );
            return true;
          }
          const nowIso = (/* @__PURE__ */ new Date()).toISOString();
          const serverReleaseDate = nowIso.split("T")[0];
          const updatedRelease = {
            ...draft,
            versionName,
            versionCode,
            applicationId,
            fileSize,
            fileSizeFormatted,
            sha256: actualSha256,
            releaseNotes: cleanReleaseNotes,
            minAndroidVersion,
            minSdkVersion,
            targetSdkVersion,
            targetAndroidVersion,
            releaseDate: serverReleaseDate,
            isPublished: true,
            binaryVerified: true,
            githubReleaseId: githubUpload.githubReleaseId,
            githubAssetId: githubUpload.githubAssetId,
            githubTagName: githubUpload.githubTagName,
            githubDownloadUrl: githubUpload.githubDownloadUrl,
            storageBackend: "github",
            publishedAt: nowIso,
            updatedAt: nowIso
          };
          let firestoreCommitted = false;
          let lastFirestoreErr = null;
          for (let attempt = 1; attempt <= 3; attempt++) {
            try {
              await saveRelease(updatedRelease);
              firestoreCommitted = true;
              break;
            } catch (fsErr) {
              lastFirestoreErr = fsErr;
              if (attempt < 3) {
                await new Promise((resolve) => setTimeout(resolve, 150 * attempt));
              }
            }
          }
          if (!firestoreCommitted) {
            await revertGitHubReleaseToDraft(githubUpload.githubReleaseId);
            console.error("Firestore commit failed after GitHub publish; reverted GitHub release to draft:", lastFirestoreErr);
            sendError(
              res,
              503,
              "Failed to commit published release state to Cloud Firestore. GitHub Release was safely reverted to draft state; please retry.",
              "STORAGE_UNAVAILABLE"
            );
            return true;
          }
          const notificationResult = await sendReleasePushNotification(updatedRelease);
          if (notificationResult.sent && notificationResult.sentAt) {
            updatedRelease.notificationSentAt = notificationResult.sentAt;
            updatedRelease.notificationMessageId = notificationResult.messageId;
            await updateReleaseNotificationMetadata(
              updatedRelease.id,
              notificationResult.sentAt,
              notificationResult.messageId
            );
          }
          sendJson(res, 200, {
            success: true,
            message: "Release published successfully.",
            release: updatedRelease,
            notification: notificationResult
          });
          return true;
        } finally {
          inFlightPublishDraftIds.delete(draftId);
        }
      }
      if ((pathname.startsWith("/api/admin/releases/") || pathname === "/api/admin/releases") && method === "DELETE") {
        const anyReq = req;
        const queryId = anyReq.query?.id || parsedUrl.searchParams.get("id");
        const pathId = pathname.startsWith("/api/admin/releases/") ? pathname.substring("/api/admin/releases/".length) : "";
        const id = (queryId || pathId || "").trim();
        if (!id) {
          sendError(res, 400, "Release ID required.");
          return true;
        }
        const deleted = await deleteRelease(id);
        if (!deleted) {
          sendError(res, 404, "Release not found.");
          return true;
        }
        sendJson(res, 200, { success: true, message: "Release deleted." });
        return true;
      }
      if (pathname === "/api/admin/notify") {
        if (method !== "POST") {
          sendError(res, 405, `Method ${method} Not Allowed. Expected POST.`);
          return true;
        }
        let body = {};
        try {
          body = await parseJsonBody(req);
        } catch (err) {
          sendError(res, 400, err instanceof Error ? err.message : "Invalid JSON body.");
          return true;
        }
        const validation = validateAndSanitizeManualNotification(body);
        if (!validation.valid) {
          sendError(res, 400, validation.error);
          return true;
        }
        const result = await sendManualPushNotification({
          title: validation.title,
          message: validation.message,
          requestId: validation.requestId
        });
        if (result.alreadySent) {
          sendJson(res, 409, {
            success: false,
            error: result.reason || "Duplicate notification prevented.",
            notification: result
          });
          return true;
        }
        if (!result.configured) {
          sendJson(res, 503, {
            success: false,
            error: result.reason || "Firebase Cloud Messaging credentials are not configured on the server.",
            notification: result
          });
          return true;
        }
        if (!result.sent) {
          sendJson(res, 502, {
            success: false,
            error: result.reason || "Failed to dispatch push notification via FCM.",
            notification: result
          });
          return true;
        }
        sendJson(res, 200, {
          success: true,
          message: `Push notification "${result.title}" sent to topic "${result.topic}".`,
          notification: result
        });
        return true;
      }
      if (pathname === "/api/admin/licenses" && method === "GET") {
        const licenses = await getAllLicenses();
        const stats = computeLicenseStats(licenses);
        sendJson(res, 200, {
          success: true,
          stats,
          licenses: licenses.map(sanitizeLicenseForResponse)
        });
        return true;
      }
      if (pathname === "/api/admin/licenses" && method === "POST") {
        let body = {};
        try {
          body = await parseJsonBody(req);
        } catch (err) {
          sendError(res, 400, err instanceof Error ? err.message : "Invalid JSON body.");
          return true;
        }
        const created = await createLifetimeLicense(body, user);
        if (!created.success) {
          sendError(res, created.status, created.error);
          return true;
        }
        sendJson(res, 201, {
          success: true,
          message: `Lifetime license generated for ${created.license.customerName} (Unactivated).`,
          generatedKey: created.generatedKey,
          license: sanitizeLicenseForResponse(created.license)
        });
        return true;
      }
      if (pathname.startsWith("/api/admin/licenses/")) {
        const anyReq = req;
        const queryId = anyReq.query?.id || parsedUrl.searchParams.get("id");
        const rawSubPath = pathname.substring("/api/admin/licenses/".length).trim();
        const isKeyRequest = rawSubPath.endsWith("/key");
        const cleanSubPath = isKeyRequest ? rawSubPath.slice(0, -"/key".length).trim() : rawSubPath;
        const licenseId = (cleanSubPath && cleanSubPath !== ":id" && cleanSubPath !== "[id]" ? cleanSubPath : queryId || "").trim();
        if (!licenseId) {
          sendError(res, 400, "License ID is required.");
          return true;
        }
        if (isKeyRequest) {
          const revealed = await revealLicenseKeyByAdmin(licenseId, user);
          if (!revealed.success) {
            sendError(res, revealed.status, revealed.error || "Failed to retrieve license key.", revealed.code);
            return true;
          }
          sendJson(res, 200, {
            success: true,
            licenseKey: revealed.licenseKey
          });
          return true;
        }
        if (method === "GET") {
          const license = await getLicenseById(licenseId);
          if (!license) {
            sendError(res, 404, "License record not found.");
            return true;
          }
          sendJson(res, 200, {
            success: true,
            license: sanitizeLicenseForResponse(license)
          });
          return true;
        }
        if (method === "POST" || method === "PATCH") {
          let body = {};
          try {
            body = await parseJsonBody(req);
          } catch (err) {
            sendError(res, 400, err instanceof Error ? err.message : "Invalid JSON body.");
            return true;
          }
          const action = typeof body.action === "string" ? body.action.trim() : "";
          if (action === "reveal" || action === "get_key") {
            const revealed = await revealLicenseKeyByAdmin(licenseId, user);
            if (!revealed.success) {
              sendError(res, revealed.status, revealed.error || "Failed to retrieve license key.", revealed.code);
              return true;
            }
            sendJson(res, 200, {
              success: true,
              licenseKey: revealed.licenseKey
            });
            return true;
          }
          if (action === "rebind" || action === "unbind") {
            const rebound = await rebindLicenseDeviceByAdmin(licenseId, body, user);
            if (!rebound.success) {
              sendError(res, rebound.status, rebound.error, rebound.code);
              return true;
            }
            sendJson(res, 200, {
              success: true,
              message: `License device unbound by administrator (${user.name}). Key is now ready for activation on a new phone.`,
              license: sanitizeLicenseForResponse(rebound.license)
            });
            return true;
          }
          if (action === "restore_device") {
            const restored = await restoreOwnerDeviceBindingByAdmin(licenseId, body, user);
            if (!restored.success) {
              sendError(res, restored.status, restored.error, restored.code);
              return true;
            }
            sendJson(res, 200, {
              success: true,
              message: `Verified owner device binding restored to ${restored.license.linkedDevice?.deviceModel} (${restored.license.linkedDevice?.deviceId}).`,
              license: sanitizeLicenseForResponse(restored.license)
            });
            return true;
          }
          if (action === "revoke") {
            const revoked = await revokeLicense(licenseId, body, user);
            if (!revoked.success) {
              sendError(res, revoked.status, revoked.error);
              return true;
            }
            sendJson(res, 200, {
              success: true,
              message: `License ${revoked.license.maskedKey} has been revoked.`,
              license: sanitizeLicenseForResponse(revoked.license)
            });
            return true;
          }
          sendError(
            res,
            400,
            'Invalid license action. Supported actions: "reveal", "rebind", "unbind", "restore_device", "revoke".'
          );
          return true;
        }
        sendError(res, 405, `Method ${method} Not Allowed on /api/admin/licenses/:id.`);
        return true;
      }
    }
    sendError(res, 404, `Endpoint ${method} ${pathname} not found.`);
    return true;
  } catch (err) {
    if (err instanceof AdminAuthConfigurationError) {
      sendError(res, err.status, err.message, err.code);
      return true;
    }
    if (err instanceof EntitlementSigningConfigurationError) {
      sendError(res, err.status, err.message, err.code);
      return true;
    }
    if (err instanceof LicenseStorageError) {
      sendError(res, 503, err.message, err.code);
      return true;
    }
    console.error("API Error:", err);
    sendError(res, 500, err instanceof Error ? err.message : "Internal Server Error");
    return true;
  }
}
export {
  PUBLIC_RELEASE_CACHE_CONTROL,
  handleApiRequest,
  sendError,
  sendJson
};
