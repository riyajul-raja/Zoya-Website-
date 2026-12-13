/**
 * Pure WebCrypto license hashing, key generation, and reversible AES-256-GCM encryption
 * for Cloudflare Workers.
 *
 * Byte-for-byte compatible with `server/licenses.ts`:
 * - Key hash: SHA-256("zoya_license_v1:" + normalizeLicenseKey(rawKey)) -> lowercase hex
 * - Key encryption: AES-256-GCM using SHA-256("zoya_aes_256_gcm:" + LICENSE_KEY_ENCRYPTION_SECRET)
 * - Wire format: "ivHex:authTagHex:ciphertextHex" (12-byte IV, 16-byte tag, lowercase hex)
 * - AAD: UTF-8("zoya_lic_aad:" + licenseId)
 */

import {
  decodeUtf8,
  encodeUtf8,
  sha256Bytes,
  sha256Hex,
  utf8ByteLength,
} from '../auth/crypto';
import type { WorkerEnv } from '../types';

export const LICENSE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const LICENSE_KEY_REGEX = /^ZOYA-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/;

export class LicenseEncryptionConfigurationError extends Error {
  public readonly status = 500;
  public readonly code = 'ENCRYPTION_NOT_CONFIGURED';

  constructor(
    message = 'LICENSE_KEY_ENCRYPTION_SECRET is not configured or shorter than 32 bytes. Server fails closed per security policy.'
  ) {
    super(message);
    this.name = 'LicenseEncryptionConfigurationError';
  }
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.byteLength; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function randomHexBytes(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

export function generateCryptographicLicenseKey(): string {
  const alphabetLen = LICENSE_ALPHABET.length; // 32 (divides 256 cleanly; rejection-safe)
  const maxValid = 256 - (256 % alphabetLen);

  const randomIndex = (): number => {
    const buf = new Uint8Array(1);
    while (true) {
      crypto.getRandomValues(buf);
      if (buf[0] < maxValid) {
        return buf[0] % alphabetLen;
      }
    }
  };

  const group = () => {
    let chars = '';
    for (let i = 0; i < 4; i++) {
      chars += LICENSE_ALPHABET[randomIndex()];
    }
    return chars;
  };

  return `ZOYA-${group()}-${group()}-${group()}`;
}

export function normalizeLicenseKey(rawKey: unknown): string {
  if (typeof rawKey !== 'string') return '';
  return rawKey.trim().toUpperCase();
}

export function isValidLicenseKeyFormat(rawKey: unknown): boolean {
  const normalized = normalizeLicenseKey(rawKey);
  return LICENSE_KEY_REGEX.test(normalized);
}

export async function hashLicenseKey(rawKey: string): Promise<string> {
  const normalized = normalizeLicenseKey(rawKey);
  return sha256Hex(`zoya_license_v1:${normalized}`);
}

export function maskLicenseKey(rawKey: string): { maskedKey: string; keyLastFour: string } {
  const normalized = normalizeLicenseKey(rawKey);
  const parts = normalized.split('-');
  const lastFour = parts.length === 4 && parts[3].length === 4 ? parts[3] : normalized.slice(-4);
  return {
    maskedKey: `ZOYA-••••-••••-${lastFour}`,
    keyLastFour: lastFour,
  };
}

export function getLicenseEncryptionSecret(env: Partial<WorkerEnv>): string {
  const envSecret = env.LICENSE_KEY_ENCRYPTION_SECRET;
  if (!envSecret || typeof envSecret !== 'string') {
    throw new LicenseEncryptionConfigurationError(
      'LICENSE_KEY_ENCRYPTION_SECRET is not configured. Server fails closed per security policy.'
    );
  }

  const trimmed = envSecret.trim();
  if (utf8ByteLength(trimmed) < 32) {
    throw new LicenseEncryptionConfigurationError(
      'LICENSE_KEY_ENCRYPTION_SECRET is too short (must be at least 32 cryptographically random bytes). Server fails closed per security policy.'
    );
  }

  return trimmed;
}

async function deriveLicenseAesKey(env: Partial<WorkerEnv>): Promise<CryptoKey> {
  const secret = getLicenseEncryptionSecret(env);
  const keyBytes = await sha256Bytes(`zoya_aes_256_gcm:${secret}`);
  return crypto.subtle.importKey(
    'raw',
    toArrayBuffer(keyBytes),
    { name: 'AES-GCM' },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function encryptLicenseKey(
  plaintextKey: string,
  licenseId: string,
  env: Partial<WorkerEnv>
): Promise<string> {
  if (!plaintextKey || typeof plaintextKey !== 'string') {
    throw new Error('Cannot encrypt empty license key.');
  }

  const key = await deriveLicenseAesKey(env);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);

  const aad = encodeUtf8(`zoya_lic_aad:${licenseId}`);
  const plaintext = encodeUtf8(plaintextKey.trim());

  const encryptedBuffer = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv: toArrayBuffer(iv),
      additionalData: toArrayBuffer(aad),
      tagLength: 128,
    },
    key,
    toArrayBuffer(plaintext)
  );

  const combined = new Uint8Array(encryptedBuffer);
  const tagOffset = combined.byteLength - 16;
  const ciphertext = combined.subarray(0, tagOffset);
  const authTag = combined.subarray(tagOffset);

  return `${bytesToHex(iv)}:${bytesToHex(authTag)}:${bytesToHex(ciphertext)}`;
}

export function getLicenseLegacyEncryptionSecret(env: Partial<WorkerEnv>): string | null {
  const envSecret = env.LICENSE_KEY_ENCRYPTION_LEGACY_SECRET;
  if (!envSecret || typeof envSecret !== 'string') {
    return null;
  }
  const trimmed = envSecret.trim();
  if (!trimmed) return null;
  if (utf8ByteLength(trimmed) < 32) {
    throw new LicenseEncryptionConfigurationError(
      'LICENSE_KEY_ENCRYPTION_LEGACY_SECRET is too short (must be at least 32 cryptographically random bytes).'
    );
  }
  return trimmed;
}

async function deriveLegacyAesKey(legacySecret: string): Promise<CryptoKey> {
  const keyBytes = await sha256Bytes(`zoya_aes_256_gcm:${legacySecret}`);
  return crypto.subtle.importKey(
    'raw',
    toArrayBuffer(keyBytes),
    { name: 'AES-GCM' },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function decryptLicenseKey(
  encryptedPayload: string,
  licenseId: string,
  env: Partial<WorkerEnv>
): Promise<string> {
  if (!encryptedPayload || typeof encryptedPayload !== 'string') {
    throw new Error('Encrypted license payload is required.');
  }

  const parts = encryptedPayload.split(':');
  if (parts.length !== 3) {
    throw new Error('Invalid encrypted license key payload format. Expected iv:authTag:ciphertext.');
  }

  const [ivHex, authTagHex, ciphertextHex] = parts;
  if (!ivHex || !authTagHex || !ciphertextHex) {
    throw new Error('Encrypted license key payload is missing required cryptographic components.');
  }

  if (!/^[0-9a-fA-F]{24}$/.test(ivHex)) {
    throw new Error('Invalid IV format for AES-256-GCM. Expected 12-byte (24-char) hex string.');
  }
  if (!/^[0-9a-fA-F]{32}$/.test(authTagHex)) {
    throw new Error(
      'Invalid authentication tag format for AES-256-GCM. Expected 16-byte (32-char) hex string.'
    );
  }
  if (!/^[0-9a-fA-F]+$/.test(ciphertextHex) || ciphertextHex.length % 2 !== 0) {
    throw new Error('Invalid ciphertext hex encoding for AES-256-GCM.');
  }

  const iv = hexToBytes(ivHex);
  const authTag = hexToBytes(authTagHex);
  const ciphertext = hexToBytes(ciphertextHex);

  const combined = new Uint8Array(ciphertext.byteLength + authTag.byteLength);
  combined.set(ciphertext, 0);
  combined.set(authTag, ciphertext.byteLength);

  const aad = encodeUtf8(`zoya_lic_aad:${licenseId}`);
  let decryptedBuffer: ArrayBuffer | null = null;

  try {
    const key = await deriveLicenseAesKey(env);
    decryptedBuffer = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: toArrayBuffer(iv),
        additionalData: toArrayBuffer(aad),
        tagLength: 128,
      },
      key,
      toArrayBuffer(combined)
    );
  } catch {
    const legacySecret = getLicenseLegacyEncryptionSecret(env);
    if (legacySecret) {
      try {
        const legacyKey = await deriveLegacyAesKey(legacySecret);
        decryptedBuffer = await crypto.subtle.decrypt(
          {
            name: 'AES-GCM',
            iv: toArrayBuffer(iv),
            additionalData: toArrayBuffer(aad),
            tagLength: 128,
          },
          legacyKey,
          toArrayBuffer(combined)
        );
      } catch {
        // Both primary and legacy failed
      }
    }
  }

  if (!decryptedBuffer) {
    throw new Error('Failed to authenticate data during AES-256-GCM decryption.');
  }

  const normalized = normalizeLicenseKey(decodeUtf8(new Uint8Array(decryptedBuffer)));
  if (!isValidLicenseKeyFormat(normalized)) {
    throw new Error('Decrypted license key does not match valid ZOYA-XXXX-XXXX-XXXX format.');
  }

  return normalized;
}
