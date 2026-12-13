/**
 * WebCrypto ES256 (ECDSA P-256 + SHA-256, IEEE P1363 64-byte r||s) offline entitlement
 * signing, verification, and public JWKS generation for Cloudflare Workers.
 *
 * Byte-for-byte wire-compatible with `server/entitlementSigning.ts`:
 * - ENTITLEMENT_ISSUER = 'https://zoya.voicehq.workers.dev' (exclusive Cloudflare issuer for signing and verification)
 * - ENTITLEMENT_AUDIENCE = 'com.riyajul.zoya'
 * - ENTITLEMENT_GRACE_TTL_SECONDS = 30 * 24 * 60 * 60 (30 days)
 * - Compact JWS signature strictly 64-byte IEEE P1363 (r || s)
 */

import {
  decodeBase64Url,
  decodeUtf8,
  encodeBase64Url,
  encodeUtf8,
  sha256Hex,
} from '../auth/crypto';
import type { WorkerEnv } from '../types';

export const ENTITLEMENT_ISSUER = 'https://zoya.voicehq.workers.dev';
export const ENTITLEMENT_AUDIENCE = 'com.riyajul.zoya';
export const ENTITLEMENT_ALGORITHM = 'ES256';
export const ENTITLEMENT_GRACE_TTL_SECONDS = 30 * 24 * 60 * 60; // 30-day offline grace policy (unchanged)
const MAX_CLOCK_SKEW_SECONDS = 60;

export class EntitlementSigningConfigurationError extends Error {
  public readonly status = 503;
  public readonly code = 'ENTITLEMENT_SIGNING_NOT_CONFIGURED';

  constructor(message: string) {
    super(message);
    this.name = 'EntitlementSigningConfigurationError';
  }
}

export interface PublicEcJwk {
  kid: string;
  kty: 'EC';
  crv: 'P-256';
  x: string;
  y: string;
}

export interface EntitlementTokenClaims {
  iss: string;
  aud: string;
  licenseId: string;
  bindingVersion: number;
  status: 'active';
  deviceId: string;
  maskedKey: string;
  kh: string;
  act: string;
  iat: number;
  exp: number;
}

export interface SignEntitlementTokenInput {
  licenseId: string;
  keyHash: string;
  maskedKey: string;
  activatedAt: string;
  deviceId: string;
  bindingVersion: number;
  status?: 'active';
}

export interface VerifyEntitlementTokenOptions {
  expectedKeyHash?: string | null;
  expectedDeviceId?: string | null;
  expectedLicenseId?: string | null;
  expectedBindingVersion?: number | null;
  nowSec?: number;
}

export interface VerifyEntitlementTokenResult {
  valid: boolean;
  header?: { alg: 'ES256'; typ: 'JWT'; kid: string };
  payload?: EntitlementTokenClaims;
  reason?: string;
}

interface LoadedSigningMaterial {
  cacheKey: string;
  activeKid: string;
  privateKey: CryptoKey;
  activePublicKey: CryptoKey;
  activePublicJwk: PublicEcJwk;
  publicKeysByKid: Map<string, { publicKey: CryptoKey; jwk: PublicEcJwk }>;
  publicJwks: PublicEcJwk[];
}

const materialCache = new Map<string, LoadedSigningMaterial>();

const BASE64URL_SEGMENT_REGEX = /^[A-Za-z0-9_-]+$/;
const KID_FORMAT_REGEX = /^[A-Za-z0-9._-]{1,64}$/;

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function normalizePemFromEnv(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('CHANGE_ME')) {
    return '';
  }

  const unquoted =
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
      ? trimmed.slice(1, -1).trim()
      : trimmed;

  if (unquoted.includes('-----BEGIN ')) {
    return unquoted.replace(/\\n/g, '\n').replace(/\r\n/g, '\n').trim();
  }

  try {
    const normalizedB64 = unquoted.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalizedB64 + '='.repeat((4 - (normalizedB64.length % 4)) % 4);
    const decoded = atob(padded).trim();
    if (decoded.includes('-----BEGIN ')) {
      return decoded.replace(/\\n/g, '\n').replace(/\r\n/g, '\n').trim();
    }
  } catch {
    // Invalid base64-encoded PEM falls through
  }

  return '';
}

function pemBodyToDerBytes(pem: string): { label: string; der: Uint8Array } {
  const match = pem.match(/-----BEGIN ([A-Z0-9 ]+)-----([\s\S]+?)-----END \1-----/);
  if (!match) {
    throw new Error('Malformed PEM structure.');
  }

  const label = match[1].trim();
  const base64Body = match[2].replace(/\s+/g, '');
  if (!base64Body) {
    throw new Error('Empty PEM body.');
  }

  const binary = atob(base64Body);
  const der = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    der[i] = binary.charCodeAt(i);
  }
  return { label, der };
}

function encodeDerLength(len: number): Uint8Array {
  if (len < 128) {
    return new Uint8Array([len]);
  }
  const bytes: number[] = [];
  let remaining = len;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining >>= 8;
  }
  return new Uint8Array([0x80 | bytes.length, ...bytes]);
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((acc, c) => acc + c.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function readDerTlv(
  bytes: Uint8Array,
  offset: number
): { tag: number; headerLen: number; contentLen: number; totalLen: number; contentStart: number } {
  if (offset + 2 > bytes.byteLength) {
    throw new Error('Truncated ASN.1 DER element.');
  }
  const tag = bytes[offset];
  const firstLen = bytes[offset + 1];
  let contentLen = 0;
  let headerLen = 2;

  if ((firstLen & 0x80) === 0) {
    contentLen = firstLen;
  } else {
    const numOctets = firstLen & 0x7f;
    if (numOctets === 0 || numOctets > 4 || offset + 2 + numOctets > bytes.byteLength) {
      throw new Error('Invalid ASN.1 DER length encoding.');
    }
    headerLen = 2 + numOctets;
    for (let i = 0; i < numOctets; i++) {
      contentLen = (contentLen << 8) | bytes[offset + 2 + i];
    }
  }

  const contentStart = offset + headerLen;
  const totalLen = headerLen + contentLen;
  if (contentStart + contentLen > bytes.byteLength) {
    throw new Error('ASN.1 DER element exceeds buffer boundary.');
  }
  return { tag, headerLen, contentLen, totalLen, contentStart };
}

/**
 * Strips the optional `[0] parameters` (tag 0xA0) field from a SEC1 `ECPrivateKey` DER SEQUENCE
 * per RFC 5915 / RFC 5958 so BoringSSL (Cloudflare `workerd`) accepts the PKCS#8-wrapped key
 * without rejecting duplicate curve parameters already specified in `AlgorithmIdentifier`.
 */
function stripSec1ParametersField(sec1Der: Uint8Array): Uint8Array {
  const outer = readDerTlv(sec1Der, 0);
  if (outer.tag !== 0x30) {
    throw new Error('SEC1 EC private key must start with ASN.1 SEQUENCE.');
  }

  const keptElements: Uint8Array[] = [];
  let cursor = outer.contentStart;
  const end = outer.contentStart + outer.contentLen;
  const P256_OID_BYTES = [0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07];

  while (cursor < end) {
    const elem = readDerTlv(sec1Der, cursor);
    if (elem.tag === 0xa0) {
      // Optional [0] parameters: validate that if present it is prime256v1 (P-256), then omit
      const paramSlice = sec1Der.subarray(elem.contentStart, elem.contentStart + elem.contentLen);
      if (
        paramSlice.byteLength !== P256_OID_BYTES.length ||
        !P256_OID_BYTES.every((b, idx) => paramSlice[idx] === b)
      ) {
        throw new Error('SEC1 EC private key is not on curve P-256 (prime256v1).');
      }
    } else {
      keptElements.push(sec1Der.subarray(cursor, cursor + elem.totalLen));
    }
    cursor += elem.totalLen;
  }

  const body = concatBytes(...keptElements);
  return concatBytes(new Uint8Array([0x30]), encodeDerLength(body.byteLength), body);
}

/**
 * Converts a SEC1 traditional EC private key (`-----BEGIN EC PRIVATE KEY-----`) for P-256
 * into a standard RFC 5958 PKCS#8 PrivateKeyInfo DER wrapper compatible with both
 * Cloudflare `workerd` (BoringSSL) and Node.js (OpenSSL).
 */
function wrapSec1P256DerInPkcs8(sec1Der: Uint8Array): Uint8Array {
  const normalizedSec1 = stripSec1ParametersField(sec1Der);
  // PKCS#8 AlgorithmIdentifier for EC prime256v1 (P-256):
  // SEQUENCE { OID 1.2.840.10045.2.1 (id-ecPublicKey), OID 1.2.840.10045.3.1.7 (prime256v1) }
  const version = new Uint8Array([0x02, 0x01, 0x00]);
  const algorithmIdentifier = new Uint8Array([
    0x30, 0x13,
    0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01,
    0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07,
  ]);
  const privateKeyOctetString = concatBytes(
    new Uint8Array([0x04]),
    encodeDerLength(normalizedSec1.byteLength),
    normalizedSec1
  );
  const inner = concatBytes(version, algorithmIdentifier, privateKeyOctetString);
  return concatBytes(new Uint8Array([0x30]), encodeDerLength(inner.byteLength), inner);
}

async function computePublicJwkKid(jwk: {
  kty: 'EC';
  crv: 'P-256';
  x: string;
  y: string;
}): Promise<string> {
  // RFC 7638 lexicographical order for EC public keys: crv, kty, x, y
  const canonical = JSON.stringify({
    crv: jwk.crv,
    kty: jwk.kty,
    x: jwk.x,
    y: jwk.y,
  });
  const thumbprint = (await sha256Hex(canonical)).slice(0, 16);
  return `zoya-es256-${thumbprint}`;
}

async function parseAdditionalPublicJwks(
  rawJson: string
): Promise<Array<{ publicKey: CryptoKey; jwk: PublicEcJwk }>> {
  const trimmed = rawJson.trim();
  if (!trimmed) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new EntitlementSigningConfigurationError(
      'ENTITLEMENT_ES256_ADDITIONAL_PUBLIC_JWKS must be a valid JSON array of public EC P-256 JWKs.'
    );
  }

  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { keys?: unknown }).keys)
      ? (parsed as { keys: unknown[] }).keys
      : null;

  if (!list) {
    throw new EntitlementSigningConfigurationError(
      'ENTITLEMENT_ES256_ADDITIONAL_PUBLIC_JWKS must be a JSON array or {"keys":[...]} object.'
    );
  }

  const results: Array<{ publicKey: CryptoKey; jwk: PublicEcJwk }> = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') {
      throw new EntitlementSigningConfigurationError(
        'Each entry in ENTITLEMENT_ES256_ADDITIONAL_PUBLIC_JWKS must be a JWK object.'
      );
    }

    const raw = item as Record<string, unknown>;
    if (
      typeof raw.kid !== 'string' ||
      !KID_FORMAT_REGEX.test(raw.kid.trim()) ||
      raw.kty !== 'EC' ||
      raw.crv !== 'P-256' ||
      typeof raw.x !== 'string' ||
      typeof raw.y !== 'string' ||
      !BASE64URL_SEGMENT_REGEX.test(raw.x) ||
      !BASE64URL_SEGMENT_REGEX.test(raw.y)
    ) {
      throw new EntitlementSigningConfigurationError(
        'Each entry in ENTITLEMENT_ES256_ADDITIONAL_PUBLIC_JWKS must include valid public fields: kid, kty="EC", crv="P-256", x, y.'
      );
    }

    const sanitizedJwk: PublicEcJwk = {
      kid: raw.kid.trim(),
      kty: 'EC',
      crv: 'P-256',
      x: raw.x,
      y: raw.y,
    };

    try {
      const publicKey = await crypto.subtle.importKey(
        'jwk',
        {
          kty: sanitizedJwk.kty,
          crv: sanitizedJwk.crv,
          x: sanitizedJwk.x,
          y: sanitizedJwk.y,
          ext: true,
        },
        {
          name: 'ECDSA',
          namedCurve: 'P-256',
        },
        false,
        ['verify']
      );
      results.push({ publicKey, jwk: sanitizedJwk });
    } catch {
      throw new EntitlementSigningConfigurationError(
        `Invalid EC P-256 public JWK for kid "${sanitizedJwk.kid}" in ENTITLEMENT_ES256_ADDITIONAL_PUBLIC_JWKS.`
      );
    }
  }

  return results;
}

async function importEcPrivateAndPublicKeys(
  pem: string,
  explicitKid?: string | null
): Promise<{
  privateKey: CryptoKey;
  publicKey: CryptoKey;
  publicJwk: PublicEcJwk;
}> {
  let pkcs8Der: Uint8Array;
  try {
    const parsed = pemBodyToDerBytes(pem);
    if (parsed.label === 'PRIVATE KEY') {
      pkcs8Der = parsed.der;
    } else if (parsed.label === 'EC PRIVATE KEY') {
      pkcs8Der = wrapSec1P256DerInPkcs8(parsed.der);
    } else {
      throw new Error(`Unsupported PEM label: ${parsed.label}`);
    }
  } catch {
    throw new EntitlementSigningConfigurationError(
      'ENTITLEMENT_ES256_PRIVATE_KEY is invalid. Expected a PEM-encoded EC P-256 (prime256v1) private key.'
    );
  }

  let extractablePrivateKey: CryptoKey;
  let nonExtractablePrivateKey: CryptoKey;
  try {
    const pkcs8Buffer = toArrayBuffer(pkcs8Der);
    extractablePrivateKey = await crypto.subtle.importKey(
      'pkcs8',
      pkcs8Buffer,
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign']
    );
    nonExtractablePrivateKey = await crypto.subtle.importKey(
      'pkcs8',
      pkcs8Buffer,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['sign']
    );
  } catch {
    throw new EntitlementSigningConfigurationError(
      'ENTITLEMENT_ES256_PRIVATE_KEY is invalid. Expected a PEM-encoded EC P-256 (prime256v1) private key.'
    );
  }

  const exported = (await crypto.subtle.exportKey(
    'jwk',
    extractablePrivateKey
  )) as unknown as Record<string, unknown>;
  if (
    !exported ||
    exported.kty !== 'EC' ||
    exported.crv !== 'P-256' ||
    typeof exported.x !== 'string' ||
    typeof exported.y !== 'string' ||
    !exported.x ||
    !exported.y
  ) {
    throw new EntitlementSigningConfigurationError(
      'ENTITLEMENT_ES256_PRIVATE_KEY must be a valid EC P-256 (prime256v1) key.'
    );
  }

  const cleanExplicitKid = typeof explicitKid === 'string' ? explicitKid.trim() : '';
  if (cleanExplicitKid && !KID_FORMAT_REGEX.test(cleanExplicitKid)) {
    throw new EntitlementSigningConfigurationError(
      'ENTITLEMENT_ES256_KEY_ID must match ^[A-Za-z0-9._-]{1,64}$.'
    );
  }

  const x = exported.x;
  const y = exported.y;
  const kid =
    cleanExplicitKid ||
    (await computePublicJwkKid({
      kty: 'EC',
      crv: 'P-256',
      x,
      y,
    }));

  const publicJwk: PublicEcJwk = {
    kid,
    kty: 'EC',
    crv: 'P-256',
    x,
    y,
  };

  const publicKey = await crypto.subtle.importKey(
    'jwk',
    {
      kty: 'EC',
      crv: 'P-256',
      x,
      y,
      ext: true,
    },
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['verify']
  );

  return {
    privateKey: nonExtractablePrivateKey,
    publicKey,
    publicJwk,
  };
}

async function loadSigningMaterial(env: Partial<WorkerEnv>): Promise<LoadedSigningMaterial> {
  const rawPrivateKey = String(env.ENTITLEMENT_ES256_PRIVATE_KEY || '');
  const rawKeyId = String(env.ENTITLEMENT_ES256_KEY_ID || '');
  const rawAdditional = String(env.ENTITLEMENT_ES256_ADDITIONAL_PUBLIC_JWKS || '');
  const cacheKey = `${rawPrivateKey}\u0000${rawKeyId}\u0000${rawAdditional}`;

  const cached = materialCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const pem = normalizePemFromEnv(rawPrivateKey);
  if (!pem) {
    throw new EntitlementSigningConfigurationError(
      'Offline entitlement signing is not configured on the server: ENTITLEMENT_ES256_PRIVATE_KEY (EC P-256 PEM private key) is required.'
    );
  }

  const { privateKey, publicKey: activePublicKey, publicJwk: activePublicJwk } =
    await importEcPrivateAndPublicKeys(pem, rawKeyId);

  const publicKeysByKid = new Map<string, { publicKey: CryptoKey; jwk: PublicEcJwk }>();
  const publicJwks: PublicEcJwk[] = [];

  publicKeysByKid.set(activePublicJwk.kid, {
    publicKey: activePublicKey,
    jwk: activePublicJwk,
  });
  publicJwks.push(activePublicJwk);

  const additional = await parseAdditionalPublicJwks(rawAdditional);
  for (const entry of additional) {
    if (!publicKeysByKid.has(entry.jwk.kid)) {
      publicKeysByKid.set(entry.jwk.kid, entry);
      publicJwks.push(entry.jwk);
    }
  }

  const material: LoadedSigningMaterial = {
    cacheKey,
    activeKid: activePublicJwk.kid,
    privateKey,
    activePublicKey,
    activePublicJwk,
    publicKeysByKid,
    publicJwks,
  };

  if (materialCache.size > 16) {
    materialCache.clear();
  }
  materialCache.set(cacheKey, material);
  return material;
}

export function clearEntitlementSigningMaterialCache(): void {
  materialCache.clear();
}

export async function assertEntitlementSigningConfigured(env: Partial<WorkerEnv>): Promise<void> {
  await loadSigningMaterial(env);
}

export async function isEntitlementSigningConfigured(env: Partial<WorkerEnv>): Promise<boolean> {
  try {
    await loadSigningMaterial(env);
    return true;
  } catch {
    return false;
  }
}

export async function getEntitlementPublicJwks(
  env: Partial<WorkerEnv>
): Promise<{ keys: PublicEcJwk[] }> {
  const material = await loadSigningMaterial(env);
  return {
    keys: material.publicJwks.map((k) => ({
      kid: k.kid,
      kty: 'EC',
      crv: 'P-256',
      x: k.x,
      y: k.y,
    })),
  };
}

export async function signEs256EntitlementToken(
  input: SignEntitlementTokenInput,
  env: Partial<WorkerEnv>,
  nowSecOverride?: number
): Promise<string> {
  const material = await loadSigningMaterial(env);

  const licenseId = typeof input.licenseId === 'string' ? input.licenseId.trim() : '';
  const deviceId = typeof input.deviceId === 'string' ? input.deviceId.trim() : '';
  const maskedKey = typeof input.maskedKey === 'string' ? input.maskedKey.trim() : '';
  const keyHash = typeof input.keyHash === 'string' ? input.keyHash.trim() : '';
  const activatedAt =
    typeof input.activatedAt === 'string' && input.activatedAt.trim()
      ? input.activatedAt.trim()
      : new Date().toISOString();

  if (input.status && input.status !== 'active') {
    throw new Error('Entitlement tokens may only be signed for active licenses.');
  }
  if (!licenseId || !deviceId || !maskedKey || !keyHash) {
    throw new Error(
      'Cannot sign entitlement token without licenseId, deviceId, maskedKey, and keyHash.'
    );
  }
  if (
    typeof input.bindingVersion !== 'number' ||
    !Number.isInteger(input.bindingVersion) ||
    input.bindingVersion < 1
  ) {
    throw new Error(
      'Cannot sign entitlement token without a valid positive integer bindingVersion.'
    );
  }

  const nowSec =
    typeof nowSecOverride === 'number' && Number.isInteger(nowSecOverride) && nowSecOverride > 0
      ? nowSecOverride
      : Math.floor(Date.now() / 1000);
  const expSec = nowSec + ENTITLEMENT_GRACE_TTL_SECONDS;

  const protectedHeader = {
    alg: ENTITLEMENT_ALGORITHM,
    typ: 'JWT',
    kid: material.activeKid,
  };

  const claims: EntitlementTokenClaims = {
    iss: ENTITLEMENT_ISSUER,
    aud: ENTITLEMENT_AUDIENCE,
    licenseId,
    bindingVersion: input.bindingVersion,
    status: 'active',
    deviceId,
    maskedKey,
    kh: keyHash,
    act: activatedAt,
    iat: nowSec,
    exp: expSec,
  };

  const headerB64 = encodeBase64Url(encodeUtf8(JSON.stringify(protectedHeader)));
  const payloadB64 = encodeBase64Url(encodeUtf8(JSON.stringify(claims)));
  const signingInput = `${headerB64}.${payloadB64}`;

  // WebCrypto ECDSA P-256 SHA-256 natively produces 64-byte IEEE P1363 (r || s)
  const sigBuffer = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    material.privateKey,
    toArrayBuffer(encodeUtf8(signingInput))
  );
  const sigBytes = new Uint8Array(sigBuffer);
  if (sigBytes.byteLength !== 64) {
    throw new Error('Unexpected ES256 signature length.');
  }

  return `${signingInput}.${encodeBase64Url(sigBytes)}`;
}

export async function verifyEs256EntitlementToken(
  token: string | null | undefined,
  env: Partial<WorkerEnv>,
  options: VerifyEntitlementTokenOptions = {}
): Promise<VerifyEntitlementTokenResult> {
  if (!token || typeof token !== 'string') {
    return { valid: false, reason: 'Entitlement token missing or invalid.' };
  }

  const trimmed = token.trim();
  const parts = trimmed.split('.');
  if (
    parts.length !== 3 ||
    !parts[0] ||
    !parts[1] ||
    !parts[2] ||
    !BASE64URL_SEGMENT_REGEX.test(parts[0]) ||
    !BASE64URL_SEGMENT_REGEX.test(parts[1]) ||
    !BASE64URL_SEGMENT_REGEX.test(parts[2])
  ) {
    return { valid: false, reason: 'Entitlement token malformed.' };
  }

  const [headerB64, payloadB64, signatureB64] = parts;

  // 1. Parse and strictly validate protected header BEFORE trusting any claim
  let headerObj: Record<string, unknown>;
  try {
    const parsedHeader = JSON.parse(decodeUtf8(decodeBase64Url(headerB64)));
    if (!parsedHeader || typeof parsedHeader !== 'object' || Array.isArray(parsedHeader)) {
      return { valid: false, reason: 'Entitlement token header invalid.' };
    }
    headerObj = parsedHeader as Record<string, unknown>;
  } catch {
    return { valid: false, reason: 'Entitlement token header parse error.' };
  }

  if (headerObj.alg !== ENTITLEMENT_ALGORITHM) {
    return {
      valid: false,
      reason: `Unsupported entitlement token algorithm "${String(headerObj.alg || '')}". Only ES256 is accepted.`,
    };
  }

  if (headerObj.typ !== 'JWT') {
    return { valid: false, reason: 'Entitlement token typ header must be JWT.' };
  }

  const kid = typeof headerObj.kid === 'string' ? headerObj.kid.trim() : '';
  if (!kid || !KID_FORMAT_REGEX.test(kid)) {
    return { valid: false, reason: 'Entitlement token header missing valid kid.' };
  }

  // 2. Resolve public verification key strictly by `kid`
  let material: LoadedSigningMaterial;
  try {
    material = await loadSigningMaterial(env);
  } catch (err) {
    return {
      valid: false,
      reason:
        err instanceof Error ? err.message : 'Entitlement verification keys are not configured.',
    };
  }

  const keyEntry = material.publicKeysByKid.get(kid);
  if (!keyEntry) {
    return { valid: false, reason: `Entitlement token key ID (kid="${kid}") is unknown.` };
  }

  // 3. Verify 64-byte IEEE P1363 ECDSA P-256 SHA-256 signature
  let signatureBytes: Uint8Array;
  try {
    signatureBytes = decodeBase64Url(signatureB64);
  } catch {
    return { valid: false, reason: 'Entitlement token ES256 signature encoding invalid.' };
  }

  if (signatureBytes.byteLength !== 64) {
    return { valid: false, reason: 'Entitlement token ES256 signature length invalid.' };
  }

  const signingInput = `${headerB64}.${payloadB64}`;
  const signatureValid = await crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    keyEntry.publicKey,
    toArrayBuffer(signatureBytes),
    toArrayBuffer(encodeUtf8(signingInput))
  );

  if (!signatureValid) {
    return { valid: false, reason: 'Entitlement token ES256 signature mismatch or untrusted.' };
  }

  // 4. Parse and strictly validate all required claims
  let rawPayload: Record<string, unknown>;
  try {
    const parsedPayload = JSON.parse(decodeUtf8(decodeBase64Url(payloadB64)));
    if (!parsedPayload || typeof parsedPayload !== 'object' || Array.isArray(parsedPayload)) {
      return { valid: false, reason: 'Entitlement token payload invalid.' };
    }
    rawPayload = parsedPayload as Record<string, unknown>;
  } catch {
    return { valid: false, reason: 'Entitlement token payload parse error.' };
  }

  if (rawPayload.iss !== ENTITLEMENT_ISSUER) {
    return { valid: false, reason: 'Entitlement token issuer (iss) mismatch.' };
  }

  if (rawPayload.aud !== ENTITLEMENT_AUDIENCE) {
    return { valid: false, reason: 'Entitlement token audience (aud) mismatch.' };
  }

  if (rawPayload.status !== 'active') {
    return { valid: false, reason: 'Entitlement token status is not active.' };
  }

  const licenseId = typeof rawPayload.licenseId === 'string' ? rawPayload.licenseId.trim() : '';
  if (!licenseId) {
    return { valid: false, reason: 'Entitlement token missing licenseId.' };
  }

  const deviceId = typeof rawPayload.deviceId === 'string' ? rawPayload.deviceId.trim() : '';
  if (!deviceId) {
    return { valid: false, reason: 'Entitlement token missing deviceId.' };
  }

  const maskedKey = typeof rawPayload.maskedKey === 'string' ? rawPayload.maskedKey.trim() : '';
  if (!maskedKey) {
    return { valid: false, reason: 'Entitlement token missing maskedKey.' };
  }

  const bindingVersion = rawPayload.bindingVersion;
  if (
    typeof bindingVersion !== 'number' ||
    !Number.isInteger(bindingVersion) ||
    bindingVersion < 1
  ) {
    return { valid: false, reason: 'Entitlement token has invalid bindingVersion.' };
  }

  const iat = rawPayload.iat;
  const exp = rawPayload.exp;
  if (
    typeof iat !== 'number' ||
    !Number.isInteger(iat) ||
    iat <= 0 ||
    typeof exp !== 'number' ||
    !Number.isInteger(exp) ||
    exp <= iat
  ) {
    return { valid: false, reason: 'Entitlement token has invalid iat/exp timestamps.' };
  }

  const nowSec =
    typeof options.nowSec === 'number' && Number.isFinite(options.nowSec)
      ? Math.floor(options.nowSec)
      : Math.floor(Date.now() / 1000);

  if (iat > nowSec + MAX_CLOCK_SKEW_SECONDS) {
    return { valid: false, reason: 'Entitlement token issued-at (iat) is in the future.' };
  }

  if (exp <= nowSec) {
    return { valid: false, reason: 'Entitlement token grace period expired.' };
  }

  const kh = typeof rawPayload.kh === 'string' ? rawPayload.kh.trim() : '';
  if (options.expectedKeyHash) {
    if (!kh || kh !== options.expectedKeyHash) {
      return { valid: false, reason: 'Entitlement token key mismatch.' };
    }
  }

  if (options.expectedDeviceId && deviceId !== options.expectedDeviceId) {
    return { valid: false, reason: 'Entitlement token was issued to a different Android device.' };
  }

  if (options.expectedLicenseId && licenseId !== options.expectedLicenseId) {
    return { valid: false, reason: 'Entitlement token licenseId mismatch.' };
  }

  if (options.expectedBindingVersion !== undefined && options.expectedBindingVersion !== null) {
    if (
      typeof options.expectedBindingVersion !== 'number' ||
      !Number.isInteger(options.expectedBindingVersion) ||
      options.expectedBindingVersion < 1 ||
      bindingVersion !== options.expectedBindingVersion
    ) {
      return {
        valid: false,
        reason: 'Entitlement token belongs to a superseded license binding version.',
      };
    }
  }

  const act =
    typeof rawPayload.act === 'string' && rawPayload.act.trim()
      ? rawPayload.act.trim()
      : new Date(iat * 1000).toISOString();

  return {
    valid: true,
    header: {
      alg: 'ES256',
      typ: 'JWT',
      kid,
    },
    payload: {
      iss: ENTITLEMENT_ISSUER,
      aud: ENTITLEMENT_AUDIENCE,
      licenseId,
      bindingVersion,
      status: 'active',
      deviceId,
      maskedKey,
      kh,
      act,
      iat,
      exp,
    },
  };
}
