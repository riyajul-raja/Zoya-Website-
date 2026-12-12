/**
 * Pure Web-standard Firestore REST API v1 typed value codec.
 * Supports string, exact 64-bit integer (number + bigint), double, boolean, null,
 * map, array, timestamp, bytes, reference, and geoPoint values with zero Node.js-only dependencies.
 */

export type FirestoreRestValue =
  | { nullValue: null }
  | { booleanValue: boolean }
  | { integerValue: string }
  | { doubleValue: number }
  | { timestampValue: string }
  | { stringValue: string }
  | { bytesValue: string }
  | { referenceValue: string }
  | { geoPointValue: { latitude: number; longitude: number } }
  | { arrayValue: { values?: FirestoreRestValue[] } }
  | { mapValue: { fields?: Record<string, FirestoreRestValue> } };

export interface FirestoreTimestampWrapper {
  __firestoreTimestamp: string;
}

export interface FirestoreDoubleWrapper {
  __firestoreDouble: number;
}

const BASE64_CHUNK_SIZE = 0x2000; // 8,192 bytes per spread call (safe from stack overflow)
const INT64_MIN = -9223372036854775808n;
const INT64_MAX = 9223372036854775807n;
const MAX_SAFE_INT_BIG = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_INT_BIG = BigInt(Number.MIN_SAFE_INTEGER);
const INTEGER_STRING_REGEX = /^-?\d+$/;

export function encodeBytesBase64(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return '';
  const parts: string[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += BASE64_CHUNK_SIZE) {
    const slice = bytes.subarray(offset, Math.min(offset + BASE64_CHUNK_SIZE, bytes.byteLength));
    parts.push(String.fromCharCode(...slice));
  }
  return btoa(parts.join(''));
}

export function decodeBytesBase64(base64: string): Uint8Array {
  if (!base64) return new Uint8Array(0);
  const cleaned = base64.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  if (!cleaned) return new Uint8Array(0);
  const padded = cleaned + '='.repeat((4 - (cleaned.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function createFirestoreTimestamp(isoStringOrDate: string | Date): FirestoreTimestampWrapper {
  const iso =
    isoStringOrDate instanceof Date
      ? isoStringOrDate.toISOString()
      : new Date(isoStringOrDate).toISOString();
  return { __firestoreTimestamp: iso };
}

export function createFirestoreDouble(value: number): FirestoreDoubleWrapper {
  if (!Number.isFinite(value)) {
    throw new Error(`Unsupported non-finite double for Firestore value: ${String(value)}`);
  }
  return { __firestoreDouble: Object.is(value, -0) ? 0 : value };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isFirestoreTimestampWrapper(value: unknown): value is FirestoreTimestampWrapper {
  return (
    isPlainObject(value) &&
    typeof value.__firestoreTimestamp === 'string' &&
    Object.keys(value).length === 1
  );
}

function isFirestoreDoubleWrapper(value: unknown): value is FirestoreDoubleWrapper {
  return (
    isPlainObject(value) &&
    typeof value.__firestoreDouble === 'number' &&
    Object.keys(value).length === 1
  );
}

/**
 * Encodes a JavaScript value into a Firestore REST API v1 typed `Value`.
 * Rejects unsafe integer numbers (> Number.MAX_SAFE_INTEGER or < Number.MIN_SAFE_INTEGER)
 * instead of silently converting them into imprecise `doubleValue` floats;
 * callers needing 64-bit integer precision beyond 2^53 - 1 should pass `bigint`.
 */
export function encodeFirestoreValue(value: unknown): FirestoreRestValue {
  if (value === null) {
    return { nullValue: null };
  }

  if (typeof value === 'boolean') {
    return { booleanValue: value };
  }

  if (isFirestoreDoubleWrapper(value)) {
    return { doubleValue: value.__firestoreDouble };
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(`Unsupported non-finite number for Firestore value: ${String(value)}`);
    }
    if (Object.is(value, -0)) {
      return { doubleValue: 0 };
    }
    if (Number.isInteger(value)) {
      if (!Number.isSafeInteger(value)) {
        throw new RangeError(
          `Unsafe JavaScript integer (${value}) cannot be encoded losslessly; use bigint for 64-bit integers outside safe integer range or createFirestoreDouble() for floats.`
        );
      }
      return { integerValue: String(value) };
    }
    return { doubleValue: value };
  }

  if (typeof value === 'bigint') {
    if (value < INT64_MIN || value > INT64_MAX) {
      throw new RangeError(
        `BigInt value (${value.toString()}) exceeds Firestore signed 64-bit integer range.`
      );
    }
    return { integerValue: value.toString() };
  }

  if (typeof value === 'string') {
    return { stringValue: value };
  }

  if (value instanceof Date) {
    return { timestampValue: value.toISOString() };
  }

  if (isFirestoreTimestampWrapper(value)) {
    return { timestampValue: value.__firestoreTimestamp };
  }

  if (value instanceof Uint8Array) {
    return { bytesValue: encodeBytesBase64(value) };
  }

  if (value instanceof ArrayBuffer) {
    return { bytesValue: encodeBytesBase64(new Uint8Array(value)) };
  }

  if (ArrayBuffer.isView(value)) {
    return {
      bytesValue: encodeBytesBase64(
        new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
      ),
    };
  }

  // Compatibility with Firestore Bytes objects exposing toUint8Array()
  if (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as { toUint8Array?: () => Uint8Array }).toUint8Array === 'function'
  ) {
    const uint8 = (value as { toUint8Array: () => Uint8Array }).toUint8Array();
    return { bytesValue: encodeBytesBase64(uint8) };
  }

  if (Array.isArray(value)) {
    const encodedValues: FirestoreRestValue[] = [];
    for (const item of value) {
      if (item === undefined) continue;
      if (Array.isArray(item)) {
        throw new Error('Firestore does not support directly nested arrays.');
      }
      encodedValues.push(encodeFirestoreValue(item));
    }
    return {
      arrayValue: encodedValues.length > 0 ? { values: encodedValues } : {},
    };
  }

  if (typeof value === 'object') {
    const fields = encodeDocumentFields(value as Record<string, unknown>);
    return {
      mapValue: Object.keys(fields).length > 0 ? { fields } : {},
    };
  }

  throw new Error(`Unsupported value type for Firestore REST serialization: ${typeof value}`);
}

/**
 * Encodes a flat/nested document object into Firestore REST `fields`,
 * skipping `undefined` values (matching `ignoreUndefinedProperties: true`).
 */
export function encodeDocumentFields(
  data: Record<string, unknown>
): Record<string, FirestoreRestValue> {
  const fields: Record<string, FirestoreRestValue> = {};
  for (const [key, val] of Object.entries(data)) {
    if (val === undefined) continue;
    fields[key] = encodeFirestoreValue(val);
  }
  return fields;
}

export interface DecodeFirestoreOptions {
  decodeTimestampAsDate?: boolean;
  /**
   * Controls how signed 64-bit `integerValue` strings outside
   * `[Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]` are returned:
   * - `'bigint'` (default): exact `bigint` without precision loss
   * - `'string'`: exact decimal string without precision loss
   */
  unsafeIntegerMode?: 'bigint' | 'string';
}

function decodeIntegerString(rawValue: unknown, options?: DecodeFirestoreOptions): number | bigint | string {
  if (typeof rawValue === 'number') {
    if (!Number.isInteger(rawValue) || !Number.isSafeInteger(rawValue)) {
      throw new RangeError(`Unsafe numeric integerValue received: ${String(rawValue)}`);
    }
    return rawValue;
  }

  const rawStr = String(rawValue ?? '').trim();
  if (!INTEGER_STRING_REGEX.test(rawStr)) {
    throw new Error(`Invalid Firestore integerValue string: "${rawStr}"`);
  }

  const big = BigInt(rawStr);
  if (big >= MIN_SAFE_INT_BIG && big <= MAX_SAFE_INT_BIG) {
    return Number(rawStr);
  }

  return options?.unsafeIntegerMode === 'string' ? rawStr : big;
}

/**
 * Decodes a Firestore REST API v1 typed `Value` back into native JS types.
 */
export function decodeFirestoreValue(
  raw: FirestoreRestValue | Record<string, unknown> | null | undefined,
  options?: DecodeFirestoreOptions
): unknown {
  if (!raw || typeof raw !== 'object') {
    return undefined;
  }

  if ('nullValue' in raw) {
    return null;
  }
  if ('booleanValue' in raw) {
    return Boolean((raw as { booleanValue: unknown }).booleanValue);
  }
  if ('integerValue' in raw) {
    return decodeIntegerString((raw as { integerValue: string | number }).integerValue, options);
  }
  if ('doubleValue' in raw) {
    return Number((raw as { doubleValue: number | string }).doubleValue);
  }
  if ('stringValue' in raw) {
    return String((raw as { stringValue: string }).stringValue);
  }
  if ('timestampValue' in raw) {
    const iso = String((raw as { timestampValue: string }).timestampValue);
    return options?.decodeTimestampAsDate ? new Date(iso) : iso;
  }
  if ('bytesValue' in raw) {
    return decodeBytesBase64(String((raw as { bytesValue: string }).bytesValue || ''));
  }
  if ('referenceValue' in raw) {
    return String((raw as { referenceValue: string }).referenceValue);
  }
  if ('geoPointValue' in raw) {
    const gp = (raw as { geoPointValue?: { latitude?: number; longitude?: number } }).geoPointValue;
    return {
      latitude: Number(gp?.latitude || 0),
      longitude: Number(gp?.longitude || 0),
    };
  }
  if ('arrayValue' in raw) {
    const arr = (raw as { arrayValue?: { values?: FirestoreRestValue[] } }).arrayValue;
    if (!arr || !Array.isArray(arr.values)) {
      return [];
    }
    return arr.values.map((item) => decodeFirestoreValue(item, options));
  }
  if ('mapValue' in raw) {
    const map = (raw as { mapValue?: { fields?: Record<string, FirestoreRestValue> } }).mapValue;
    if (!map || !map.fields) {
      return {};
    }
    return decodeDocumentFields(map.fields, options);
  }

  return undefined;
}

/**
 * Decodes Firestore REST `document.fields` into a plain JS object.
 */
export function decodeDocumentFields(
  fields: Record<string, FirestoreRestValue> | undefined,
  options?: DecodeFirestoreOptions
): Record<string, any> {
  if (!fields || typeof fields !== 'object') {
    return {};
  }
  const out: Record<string, any> = {};
  for (const [key, val] of Object.entries(fields)) {
    out[key] = decodeFirestoreValue(val, options);
  }
  return out;
}

const SIMPLE_FIELD_SEGMENT_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Escapes a single literal field key (never splitting on `.`), so literal keys
 * containing dots (e.g. `"meta.dot"`) are backtick-quoted for Firestore masks/queries.
 */
export function escapeFieldSegment(segment: string): string {
  if (!segment) {
    throw new Error('Invalid Firestore field path: field segment cannot be empty.');
  }
  if (SIMPLE_FIELD_SEGMENT_REGEX.test(segment)) {
    return segment;
  }
  const escaped = segment.replace(/\\/g, '\\\\').replace(/`/g, '\\`');
  return `\`${escaped}\``;
}

/**
 * Escapes a dotted field path string for `structuredQuery` and explicit field paths.
 * Rejects invalid empty segments (such as `""`, `".foo"`, `"foo."`, or `"a..b"`).
 */
export function escapeFieldPath(fieldPath: string): string {
  if (!fieldPath || fieldPath.trim().length === 0) {
    throw new Error('Invalid Firestore field path: field path cannot be empty.');
  }
  const segments = fieldPath.split('.');
  if (segments.some((s) => s.length === 0)) {
    throw new Error(`Invalid Firestore field path "${fieldPath}": empty segment is not allowed.`);
  }
  return segments.map(escapeFieldSegment).join('.');
}

/**
 * Recursively collects leaf field paths for Firestore REST `updateMask.fieldPaths`
 * so `{ merge: true }` matches Firebase Admin SDK deep-merge semantics without
 * clobbering sibling keys inside nested maps, while treating literal dotted keys as single segments.
 */
export function collectMergeMaskFieldPaths(
  fields: Record<string, FirestoreRestValue>,
  escapedPrefix = ''
): string[] {
  const paths: string[] = [];
  for (const [key, val] of Object.entries(fields)) {
    const escapedKey = escapeFieldSegment(key);
    const fullPath = escapedPrefix ? `${escapedPrefix}.${escapedKey}` : escapedKey;

    if (
      val &&
      typeof val === 'object' &&
      'mapValue' in val &&
      val.mapValue?.fields &&
      Object.keys(val.mapValue.fields).length > 0
    ) {
      paths.push(...collectMergeMaskFieldPaths(val.mapValue.fields, fullPath));
    } else {
      paths.push(fullPath);
    }
  }
  return paths;
}
