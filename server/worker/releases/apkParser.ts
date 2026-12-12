/**
 * Pure Web-Standard Android APK (ZIP + AXML) parser for Cloudflare Workers.
 * Zero Node `zlib` or `Buffer` dependencies — uses `Uint8Array`, `DataView`,
 * `TextDecoder`, and Web Streams `DecompressionStream('deflate-raw')`.
 *
 * Byte-for-byte compatible with `server/apkParser.ts`.
 */

export const OFFICIAL_ZOYA_PACKAGE = 'com.riyajul.zoya';

export interface ExtractedApkMetadata {
  packageName: string;
  versionName: string;
  versionCode: number;
  minSdkVersion: number | null;
  targetSdkVersion: number | null;
  minAndroidVersion: string;
  targetAndroidVersion: string | null;
  fileSize: number;
  fileSizeFormatted: string;
}

const utf8Decoder = new TextDecoder('utf-8');
const utf16LeDecoder = new TextDecoder('utf-16le');

export function isValidApkHeader(bytes: Uint8Array | null | undefined): boolean {
  return (
    Boolean(bytes) &&
    bytes!.byteLength >= 4 &&
    bytes![0] === 0x50 &&
    bytes![1] === 0x4b &&
    bytes![2] === 0x03 &&
    bytes![3] === 0x04
  );
}

export function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

export function formatAndroidSdk(sdkVersion: number | null | undefined, isMin = true): string {
  if (!sdkVersion || Number.isNaN(sdkVersion) || sdkVersion <= 0) {
    return isMin ? 'Not specified in APK' : 'Not specified';
  }
  const sdkMap: Record<number, string> = {
    21: 'Android 5.0',
    22: 'Android 5.1',
    23: 'Android 6.0',
    24: 'Android 7.0',
    25: 'Android 7.1',
    26: 'Android 8.0',
    27: 'Android 8.1',
    28: 'Android 9.0',
    29: 'Android 10.0',
    30: 'Android 11.0',
    31: 'Android 12.0',
    32: 'Android 12L',
    33: 'Android 13.0',
    34: 'Android 14.0',
    35: 'Android 15.0',
  };
  const base = sdkMap[sdkVersion] || 'Android';
  return isMin ? `${base} (API ${sdkVersion})+` : `${base} (API ${sdkVersion})`;
}

function readUInt16LE(view: DataView, offset: number): number {
  return view.getUint16(offset, true);
}

function readUInt32LE(view: DataView, offset: number): number {
  return view.getUint32(offset, true);
}

function readInt32LE(view: DataView, offset: number): number {
  return view.getInt32(offset, true);
}

const MAX_MANIFEST_INFLATED_BYTES = 16 * 1024 * 1024; // 16 MiB zip-bomb safeguard for AndroidManifest.xml

export type ApkRangeReader = (offset: number, length: number) => Promise<Uint8Array>;

/**
 * Inflates raw DEFLATE (`deflate-raw`) bytes using Web Streams `DecompressionStream`
 * with concurrent write/read consumption so large payloads (>64 KB, e.g. >256 KB
 * AndroidManifest.xml files) never deadlock on internal transform-stream backpressure.
 */
export async function inflateRawBytes(
  compressed: Uint8Array,
  maxOutputBytes = MAX_MANIFEST_INFLATED_BYTES
): Promise<Uint8Array> {
  if (!compressed || compressed.byteLength === 0) {
    throw new Error('Invalid DEFLATE payload: compressed buffer is empty.');
  }

  const copy = new Uint8Array(compressed.byteLength);
  copy.set(compressed);

  const writeChunkSize = 32 * 1024;
  let offset = 0;

  const sourceStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= copy.byteLength) {
        controller.close();
        return;
      }
      const end = Math.min(offset + writeChunkSize, copy.byteLength);
      controller.enqueue(copy.subarray(offset, end));
      offset = end;
    },
  });

  const decompressedStream = sourceStream.pipeThrough(
    new DecompressionStream('deflate-raw') as unknown as TransformStream<Uint8Array, Uint8Array>
  );
  const reader = decompressedStream.getReader();

  const chunks: Uint8Array[] = [];
  let totalLen = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        totalLen += value.byteLength;
        if (totalLen > maxOutputBytes) {
          const limitErr = new Error(
            `AndroidManifest.xml decompressed size exceeds maximum safe limit (${maxOutputBytes} bytes).`
          );
          await reader.cancel(limitErr).catch(() => {});
          throw limitErr;
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return out;
}

/**
 * Extracts raw AndroidManifest.xml bytes from an APK (ZIP) `Uint8Array`.
 * Supports both Central Directory lookup (handles streaming data descriptors)
 * and sequential Local File Header scanning.
 */
async function extractAndroidManifestBytes(zipBytes: Uint8Array): Promise<Uint8Array> {
  if (
    zipBytes.byteLength < 22 ||
    zipBytes[0] !== 0x50 ||
    zipBytes[1] !== 0x4b ||
    zipBytes[2] !== 0x03 ||
    zipBytes[3] !== 0x04
  ) {
    throw new Error('Invalid APK file: File is not a valid ZIP/APK archive.');
  }

  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);

  // 1. Locate End of Central Directory (EOCD) record (0x06054b50) from end of buffer
  const maxCommentLength = 65535;
  const searchStart = Math.max(0, zipBytes.byteLength - 22 - maxCommentLength);
  let eocdOffset = -1;
  for (let i = zipBytes.byteLength - 22; i >= searchStart; i--) {
    if (readUInt32LE(view, i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }

  if (eocdOffset !== -1) {
    const cdSize = readUInt32LE(view, eocdOffset + 12);
    const cdOffset = readUInt32LE(view, eocdOffset + 16);

    if (cdOffset + cdSize <= zipBytes.byteLength) {
      let ptr = cdOffset;
      const cdEnd = cdOffset + cdSize;
      while (ptr + 46 <= cdEnd) {
        const sig = readUInt32LE(view, ptr);
        if (sig !== 0x02014b50) break;

        const compressionMethod = readUInt16LE(view, ptr + 10);
        const compressedSize = readUInt32LE(view, ptr + 20);
        const fileNameLen = readUInt16LE(view, ptr + 28);
        const extraLen = readUInt16LE(view, ptr + 30);
        const commentLen = readUInt16LE(view, ptr + 32);
        const localHeaderOffset = readUInt32LE(view, ptr + 42);

        const nameStart = ptr + 46;
        if (nameStart + fileNameLen > zipBytes.byteLength) break;
        const entryName = utf8Decoder.decode(zipBytes.subarray(nameStart, nameStart + fileNameLen));

        if (entryName === 'AndroidManifest.xml') {
          if (localHeaderOffset + 30 > zipBytes.byteLength) {
            throw new Error('Corrupted APK: Invalid local header offset for AndroidManifest.xml.');
          }
          const localSig = readUInt32LE(view, localHeaderOffset);
          if (localSig !== 0x04034b50) {
            throw new Error('Corrupted APK: Invalid local file header signature for AndroidManifest.xml.');
          }
          const localNameLen = readUInt16LE(view, localHeaderOffset + 26);
          const localExtraLen = readUInt16LE(view, localHeaderOffset + 28);
          const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
          const dataEnd = dataStart + compressedSize;

          if (dataEnd > zipBytes.byteLength) {
            throw new Error('Corrupted APK: AndroidManifest.xml data extends beyond file boundary.');
          }

          const rawSlice = zipBytes.subarray(dataStart, dataEnd);
          if (compressionMethod === 0) {
            return rawSlice;
          }
          if (compressionMethod === 8) {
            return inflateRawBytes(rawSlice);
          }
          throw new Error(`Unsupported ZIP compression method (${compressionMethod}) for AndroidManifest.xml.`);
        }

        ptr = nameStart + fileNameLen + extraLen + commentLen;
      }
    }
  }

  // 2. Fallback: Scan Local File Headers sequentially
  let offset = 0;
  while (offset + 30 <= zipBytes.byteLength) {
    const sig = readUInt32LE(view, offset);
    if (sig !== 0x04034b50) break;

    const compressionMethod = readUInt16LE(view, offset + 8);
    const compressedSize = readUInt32LE(view, offset + 18);
    const fileNameLen = readUInt16LE(view, offset + 26);
    const extraLen = readUInt16LE(view, offset + 28);
    const nameStart = offset + 30;

    if (nameStart + fileNameLen > zipBytes.byteLength) break;
    const entryName = utf8Decoder.decode(zipBytes.subarray(nameStart, nameStart + fileNameLen));
    const dataStart = nameStart + fileNameLen + extraLen;
    const dataEnd = dataStart + compressedSize;

    if (entryName === 'AndroidManifest.xml') {
      if (dataEnd > zipBytes.byteLength || compressedSize === 0) {
        throw new Error('Invalid APK: Cannot read AndroidManifest.xml payload.');
      }
      const rawSlice = zipBytes.subarray(dataStart, dataEnd);
      if (compressionMethod === 0) return rawSlice;
      if (compressionMethod === 8) return inflateRawBytes(rawSlice);
      throw new Error(`Unsupported compression method (${compressionMethod}) for AndroidManifest.xml.`);
    }

    if (compressedSize === 0) break;
    offset = dataEnd;
  }

  throw new Error('Invalid APK file: AndroidManifest.xml was not found inside the archive.');
}

/**
 * Zero-buffering APK manifest extractor using targeted byte-range reads (e.g. Cloudflare R2 `get(key, { range })`).
 * Reads only the 4-byte ZIP magic header, the EOCD tail (<=64 KB), the Central Directory (typically <200 KB),
 * and the compressed AndroidManifest.xml entry (<100 KB), avoiding loading a 27+ MB APK into Worker memory.
 */
async function extractAndroidManifestBytesFromRangeReader(
  fileSize: number,
  readRange: ApkRangeReader
): Promise<Uint8Array> {
  if (!Number.isInteger(fileSize) || fileSize < 64) {
    throw new Error('Invalid APK file: File is empty or too small to be an Android APK.');
  }

  // 1. Validate PK\x03\x04 ZIP local file header magic bytes (4 bytes only)
  const magic = await readRange(0, 4);
  if (!isValidApkHeader(magic)) {
    throw new Error('Invalid APK file: File is not a valid ZIP/APK archive.');
  }

  // 2. Read tail window to locate End of Central Directory (EOCD) record (max 22 + 65535 bytes)
  const maxTailSize = Math.min(fileSize, 22 + 65535);
  const tailOffset = fileSize - maxTailSize;
  const tailBytes = await readRange(tailOffset, maxTailSize);
  const tailView = new DataView(tailBytes.buffer, tailBytes.byteOffset, tailBytes.byteLength);

  let eocdRelative = -1;
  for (let i = tailBytes.byteLength - 22; i >= 0; i--) {
    if (readUInt32LE(tailView, i) === 0x06054b50) {
      eocdRelative = i;
      break;
    }
  }

  if (eocdRelative === -1) {
    throw new Error('Invalid APK file: Could not locate ZIP End of Central Directory (EOCD) record.');
  }

  const cdSize = readUInt32LE(tailView, eocdRelative + 12);
  const cdOffset = readUInt32LE(tailView, eocdRelative + 16);

  if (cdSize === 0 || cdOffset + cdSize > fileSize) {
    throw new Error('Corrupted APK: ZIP Central Directory offset/size exceeds file boundary.');
  }
  if (cdSize > 8 * 1024 * 1024) {
    throw new Error('Invalid APK file: ZIP Central Directory exceeds safe inspection limit (8 MB).');
  }

  // 3. Read Central Directory (reuse tail bytes if CD is already inside tail window)
  let cdBytes: Uint8Array;
  if (cdOffset >= tailOffset && cdOffset + cdSize <= tailOffset + tailBytes.byteLength) {
    const startInTail = cdOffset - tailOffset;
    cdBytes = tailBytes.subarray(startInTail, startInTail + cdSize);
  } else {
    cdBytes = await readRange(cdOffset, cdSize);
  }

  if (cdBytes.byteLength < cdSize) {
    throw new Error('Corrupted APK: Truncated ZIP Central Directory read.');
  }

  const cdView = new DataView(cdBytes.buffer, cdBytes.byteOffset, cdBytes.byteLength);
  let ptr = 0;

  while (ptr + 46 <= cdBytes.byteLength) {
    const sig = readUInt32LE(cdView, ptr);
    if (sig !== 0x02014b50) break;

    const compressionMethod = readUInt16LE(cdView, ptr + 10);
    const compressedSize = readUInt32LE(cdView, ptr + 20);
    const fileNameLen = readUInt16LE(cdView, ptr + 28);
    const extraLen = readUInt16LE(cdView, ptr + 30);
    const commentLen = readUInt16LE(cdView, ptr + 32);
    const localHeaderOffset = readUInt32LE(cdView, ptr + 42);

    const nameStart = ptr + 46;
    if (nameStart + fileNameLen > cdBytes.byteLength) break;
    const entryName = utf8Decoder.decode(cdBytes.subarray(nameStart, nameStart + fileNameLen));

    if (entryName === 'AndroidManifest.xml') {
      if (localHeaderOffset + 30 > fileSize) {
        throw new Error('Corrupted APK: Invalid local header offset for AndroidManifest.xml.');
      }
      if (compressedSize > MAX_MANIFEST_INFLATED_BYTES) {
        throw new Error('Invalid APK: AndroidManifest.xml compressed entry exceeds maximum safe limit.');
      }

      // 4. Read Local File Header (30 bytes) + variable name/extra + compressed payload
      const lfhBytes = await readRange(localHeaderOffset, 30);
      if (lfhBytes.byteLength < 30) {
        throw new Error('Corrupted APK: Truncated local file header for AndroidManifest.xml.');
      }
      const lfhView = new DataView(lfhBytes.buffer, lfhBytes.byteOffset, lfhBytes.byteLength);
      if (readUInt32LE(lfhView, 0) !== 0x04034b50) {
        throw new Error('Corrupted APK: Invalid local file header signature for AndroidManifest.xml.');
      }
      const localNameLen = readUInt16LE(lfhView, 26);
      const localExtraLen = readUInt16LE(lfhView, 28);
      const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
      const dataEnd = dataStart + compressedSize;

      if (dataEnd > fileSize || compressedSize === 0) {
        throw new Error('Corrupted APK: AndroidManifest.xml data extends beyond file boundary.');
      }

      const rawSlice = await readRange(dataStart, compressedSize);
      if (rawSlice.byteLength !== compressedSize) {
        throw new Error('Corrupted APK: Truncated AndroidManifest.xml payload read.');
      }

      if (compressionMethod === 0) {
        return rawSlice;
      }
      if (compressionMethod === 8) {
        return inflateRawBytes(rawSlice);
      }
      throw new Error(`Unsupported ZIP compression method (${compressionMethod}) for AndroidManifest.xml.`);
    }

    ptr = nameStart + fileNameLen + extraLen + commentLen;
  }

  throw new Error('Invalid APK file: AndroidManifest.xml was not found inside the archive.');
}

/**
 * Decodes Android Binary XML (AXML) format from AndroidManifest.xml
 * to extract packageName, versionCode, versionName, minSdkVersion, and targetSdkVersion.
 */
function parseBinaryAndroidManifest(axml: Uint8Array): {
  packageName: string;
  versionName: string;
  versionCode: number;
  minSdkVersion: number | null;
  targetSdkVersion: number | null;
} {
  if (axml.byteLength < 8) {
    throw new Error('Invalid AndroidManifest.xml: File is too small.');
  }

  const view = new DataView(axml.buffer, axml.byteOffset, axml.byteLength);
  const xmlChunkType = readUInt16LE(view, 0);
  const xmlHeaderSize = readUInt16LE(view, 2);
  if (xmlChunkType !== 0x0003) {
    throw new Error('Invalid AndroidManifest.xml: Not in compiled Android Binary XML (AXML) format.');
  }

  let strings: string[] = [];
  let resourceIds: number[] = [];

  let packageName = '';
  let versionName = '';
  let versionCode = 0;
  let versionCodeMajor = 0;
  let minSdkVersion: number | null = null;
  let targetSdkVersion: number | null = null;

  let offset = xmlHeaderSize;
  while (offset + 8 <= axml.byteLength) {
    const chunkType = readUInt16LE(view, offset);
    const headerSize = readUInt16LE(view, offset + 2);
    const chunkSize = readUInt32LE(view, offset + 4);

    if (chunkSize < 8 || offset + chunkSize > axml.byteLength) {
      break;
    }

    // RES_STRING_POOL_TYPE = 0x0001
    if (chunkType === 0x0001) {
      const stringCount = readUInt32LE(view, offset + 8);
      const flags = readUInt32LE(view, offset + 16);
      const stringsStart = readUInt32LE(view, offset + 20);
      const isUtf8 = (flags & 0x0100) !== 0;

      const offsetsBase = offset + headerSize;
      const poolDataBase = offset + stringsStart;
      strings = new Array(stringCount);

      for (let i = 0; i < stringCount; i++) {
        if (offsetsBase + (i + 1) * 4 > offset + chunkSize) {
          strings[i] = '';
          continue;
        }
        const strOffset = poolDataBase + readUInt32LE(view, offsetsBase + i * 4);
        if (strOffset >= offset + chunkSize) {
          strings[i] = '';
          continue;
        }

        if (isUtf8) {
          let p = strOffset;
          const u16Len = axml[p++];
          if ((u16Len & 0x80) !== 0) p++;
          let u8Len = axml[p++];
          if ((u8Len & 0x80) !== 0) {
            u8Len = ((u8Len & 0x7f) << 8) | axml[p++];
          }
          strings[i] = utf8Decoder.decode(
            axml.subarray(p, Math.min(p + u8Len, offset + chunkSize))
          );
        } else {
          let p = strOffset;
          let u16Len = readUInt16LE(view, p);
          p += 2;
          if ((u16Len & 0x8000) !== 0) {
            u16Len = ((u16Len & 0x7fff) << 16) | readUInt16LE(view, p);
            p += 2;
          }
          const byteLen = u16Len * 2;
          strings[i] = utf16LeDecoder.decode(
            axml.subarray(p, Math.min(p + byteLen, offset + chunkSize))
          );
        }
      }
    }
    // RES_XML_RESOURCE_MAP_TYPE = 0x0180
    else if (chunkType === 0x0180) {
      const count = Math.floor((chunkSize - headerSize) / 4);
      resourceIds = new Array(count);
      for (let i = 0; i < count; i++) {
        resourceIds[i] = readUInt32LE(view, offset + headerSize + i * 4);
      }
    }
    // RES_XML_START_ELEMENT_TYPE = 0x0102
    else if (chunkType === 0x0102) {
      const nameIdx = readInt32LE(view, offset + 20);
      const attrStart = readUInt16LE(view, offset + 24);
      const attrSize = readUInt16LE(view, offset + 26) || 20;
      const attrCount = readUInt16LE(view, offset + 28);

      const elemName = nameIdx >= 0 && nameIdx < strings.length ? strings[nameIdx] : '';
      const attrsBase = offset + 16 + attrStart;

      for (let i = 0; i < attrCount; i++) {
        const aOff = attrsBase + i * attrSize;
        if (aOff + 20 > offset + chunkSize) break;

        const attrNameIdx = readInt32LE(view, aOff + 4);
        const rawValueIdx = readInt32LE(view, aOff + 8);
        const dataType = axml[aOff + 15];
        const dataValue = readInt32LE(view, aOff + 16);

        const attrName = attrNameIdx >= 0 && attrNameIdx < strings.length ? strings[attrNameIdx] : '';
        const resId = attrNameIdx >= 0 && attrNameIdx < resourceIds.length ? resourceIds[attrNameIdx] : 0;

        let strVal = '';
        if (rawValueIdx >= 0 && rawValueIdx < strings.length) {
          strVal = strings[rawValueIdx];
        } else if (dataType === 0x03 && dataValue >= 0 && dataValue < strings.length) {
          strVal = strings[dataValue];
        } else {
          strVal = String(dataValue);
        }

        const intVal =
          dataType === 0x10 || dataType === 0x11
            ? dataValue
            : parseInt(strVal, 10);

        if (elemName === 'manifest') {
          if (attrName === 'package' && strVal) {
            packageName = strVal.trim();
          } else if (attrName === 'versionCode' || resId === 0x0101021b) {
            if (!Number.isNaN(intVal)) versionCode = intVal;
          } else if (attrName === 'versionCodeMajor' || resId === 0x01010576) {
            if (!Number.isNaN(intVal)) versionCodeMajor = intVal;
          } else if (attrName === 'versionName' || resId === 0x0101021c) {
            if (strVal) versionName = strVal.trim();
          }
        } else if (elemName === 'uses-sdk') {
          if (attrName === 'minSdkVersion' || resId === 0x0101020c) {
            if (!Number.isNaN(intVal) && intVal > 0) minSdkVersion = intVal;
          } else if (attrName === 'targetSdkVersion' || resId === 0x01010270) {
            if (!Number.isNaN(intVal) && intVal > 0) targetSdkVersion = intVal;
          }
        }
      }
    }

    offset += chunkSize;
  }

  const finalVersionCode =
    versionCodeMajor > 0
      ? versionCodeMajor * 0x100000000 + (versionCode >>> 0)
      : versionCode;

  return {
    packageName,
    versionName,
    versionCode: finalVersionCode,
    minSdkVersion,
    targetSdkVersion,
  };
}

/**
 * Inspects an Android APK `Uint8Array`, validates its ZIP & binary AndroidManifest.xml structure,
 * and returns extracted release metadata.
 */
export async function parseApkBuffer(apkBytes: Uint8Array): Promise<ExtractedApkMetadata> {
  if (!apkBytes || apkBytes.byteLength < 64) {
    throw new Error('Invalid APK file: File is empty or too small to be an Android APK.');
  }

  const manifestBytes = await extractAndroidManifestBytes(apkBytes);
  const parsed = parseBinaryAndroidManifest(manifestBytes);

  if (!parsed.packageName) {
    throw new Error('Invalid APK file: Could not extract Android package name from AndroidManifest.xml.');
  }
  if (!parsed.versionName) {
    throw new Error('Invalid APK file: Could not extract versionName from AndroidManifest.xml.');
  }
  if (!parsed.versionCode || parsed.versionCode <= 0 || !Number.isInteger(parsed.versionCode)) {
    throw new Error('Invalid APK file: Could not extract a valid integer versionCode from AndroidManifest.xml.');
  }

  const fileSize = apkBytes.byteLength;

  return {
    packageName: parsed.packageName,
    versionName: parsed.versionName,
    versionCode: parsed.versionCode,
    minSdkVersion: parsed.minSdkVersion,
    targetSdkVersion: parsed.targetSdkVersion,
    minAndroidVersion: formatAndroidSdk(parsed.minSdkVersion, true),
    targetAndroidVersion: parsed.targetSdkVersion ? formatAndroidSdk(parsed.targetSdkVersion, false) : null,
    fileSize,
    fileSizeFormatted: formatBytes(fileSize),
  };
}

/**
 * Zero-buffering APK parser backed by byte-range reads (e.g., Cloudflare R2 `bucket.get(key, { range })`).
 * Reads only the ZIP header, EOCD tail, Central Directory, and compressed `AndroidManifest.xml`,
 * staying well under Cloudflare Workers Free-tier memory and CPU limits even for 25–100 MB APKs.
 */
export async function parseApkFromRangeReader(
  fileSize: number,
  readRange: ApkRangeReader
): Promise<ExtractedApkMetadata> {
  if (!Number.isSafeInteger(fileSize) || fileSize < 64) {
    throw new Error('Invalid APK file: File is empty or too small to be an Android APK.');
  }

  const manifestBytes = await extractAndroidManifestBytesFromRangeReader(fileSize, readRange);
  const parsed = parseBinaryAndroidManifest(manifestBytes);

  if (!parsed.packageName) {
    throw new Error('Invalid APK file: Could not extract Android package name from AndroidManifest.xml.');
  }
  if (!parsed.versionName) {
    throw new Error('Invalid APK file: Could not extract versionName from AndroidManifest.xml.');
  }
  if (!parsed.versionCode || parsed.versionCode <= 0 || !Number.isInteger(parsed.versionCode)) {
    throw new Error('Invalid APK file: Could not extract a valid integer versionCode from AndroidManifest.xml.');
  }

  return {
    packageName: parsed.packageName,
    versionName: parsed.versionName,
    versionCode: parsed.versionCode,
    minSdkVersion: parsed.minSdkVersion,
    targetSdkVersion: parsed.targetSdkVersion,
    minAndroidVersion: formatAndroidSdk(parsed.minSdkVersion, true),
    targetAndroidVersion: parsed.targetSdkVersion ? formatAndroidSdk(parsed.targetSdkVersion, false) : null,
    fileSize,
    fileSizeFormatted: formatBytes(fileSize),
  };
}

