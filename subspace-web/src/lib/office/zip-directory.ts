import { tooBig, unreadable } from "./errors.ts";

/**
 * Reads a zip package's central directory straight from its bytes, so the
 * preview can refuse a dangerous or oversized package before anything is
 * inflated: too many entries, more declared bytes than the budget, a
 * compression ratio only a zip bomb has, or a name that climbs out of the
 * package. ZIP64 records are read too. Pure: bytes in, entries out.
 */

/** The limits a package must meet before it is opened. */
export interface ZipLimits {
  /** Most entries, folders included. */
  readonly maxEntries: number;
  /** Most bytes all entries may inflate to, declared or counted. */
  readonly maxExpandedBytes: number;
  /** Highest inflated-to-stored ratio for an entry over `ratioFloorBytes`. */
  readonly maxCompressionRatio: number;
  /** Entries that declare fewer inflated bytes than this skip the ratio check. */
  readonly ratioFloorBytes: number;
}

/**
 * Most entries a package may hold for a preview. On purpose this is far
 * below the API's upload check (10,000), because the preview inflates in
 * the browser's memory; a package past it shows the too-big card, which
 * still offers the download.
 */
export const ZIP_MAX_ENTRIES = 1024;

/**
 * Most bytes a preview inflates from one package. Below the API's upload
 * check (250 MB) on purpose, for the same reason as `ZIP_MAX_ENTRIES`.
 */
export const ZIP_MAX_EXPANDED_BYTES = 100_000_000;

/**
 * Highest ratio of inflated to stored bytes for a large entry. Office XML
 * compresses well, but not this well; single-layer deflate bombs come close
 * to the format's ceiling of about 1,000 to 1.
 */
export const ZIP_MAX_COMPRESSION_RATIO = 250;

/** Entries smaller than this when inflated are too small to matter for the ratio. */
export const ZIP_RATIO_FLOOR_BYTES = 1_048_576;

export const DEFAULT_ZIP_LIMITS: ZipLimits = {
  maxEntries: ZIP_MAX_ENTRIES,
  maxExpandedBytes: ZIP_MAX_EXPANDED_BYTES,
  maxCompressionRatio: ZIP_MAX_COMPRESSION_RATIO,
  ratioFloorBytes: ZIP_RATIO_FLOOR_BYTES,
};

/** One entry as the central directory declares it. Sizes may lie; reads count the real bytes. */
export interface ZipEntryRecord {
  readonly name: string;
  readonly directory: boolean;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
}

/** "PK\x05\x06", the end of central directory record. */
const END_SIGNATURE = 101_010_256;

/** "PK\x06\x06", the ZIP64 end of central directory record. */
const ZIP64_END_SIGNATURE = 101_075_792;

/** "PK\x06\x07", the ZIP64 end of central directory locator. */
const ZIP64_LOCATOR_SIGNATURE = 117_853_008;

/** "PK\x01\x02", a central directory file header. */
const ENTRY_SIGNATURE = 33_639_248;
const END_RECORD_BYTES = 22;
const MAX_COMMENT_BYTES = 65_535;
const ENTRY_HEADER_BYTES = 46;
const ZIP64_LOCATOR_BYTES = 20;

/** A 16-bit field at its maximum means "see the ZIP64 record". */
const MAX_UINT16 = 65_535;

/** A 32-bit field at its maximum means "see the ZIP64 record". */
const MAX_UINT32 = 4_294_967_295;

/** The ZIP64 extended information extra field. */
const ZIP64_EXTRA_ID = 1;

/** General purpose flag: the entry is encrypted. */
const FLAG_ENCRYPTED = 1;

/** General purpose flag: the name is UTF-8. */
const FLAG_UTF8 = 2048;
const METHOD_STORED = 0;
const METHOD_DEFLATE = 8;

/** True when a flag bit (a power of two) is set. */
function hasFlag(flags: number, bit: number): boolean {
  return Math.floor(flags / bit) % 2 === 1;
}

/** Where the central directory is and how many entries it says it has. */
interface Directory {
  readonly offset: number;
  readonly count: number;
}

function findEndRecord(view: DataView): number {
  const lowest = Math.max(
    0,
    view.byteLength - END_RECORD_BYTES - MAX_COMMENT_BYTES,
  );

  for (let at = view.byteLength - END_RECORD_BYTES; at >= lowest; at--) {
    if (view.getUint32(at, true) === END_SIGNATURE) return at;
  }

  throw unreadable("The file is not a zip package.");
}

function readBigNumber(view: DataView, at: number): number {
  const value = view.getBigUint64(at, true);

  if (value > BigInt(Number.MAX_SAFE_INTEGER))
    throw unreadable("A zip size is out of range.");

  return Number(value);
}

function locateDirectory(view: DataView): Directory {
  const end = findEndRecord(view);
  const count = view.getUint16(end + 10, true);
  const offset = view.getUint32(end + 16, true);

  if (count !== MAX_UINT16 && offset !== MAX_UINT32) return { offset, count };

  const locator = end - ZIP64_LOCATOR_BYTES;

  if (
    locator < 0 ||
    view.getUint32(locator, true) !== ZIP64_LOCATOR_SIGNATURE
  ) {
    throw unreadable("The zip package's ZIP64 record is missing.");
  }

  const record = readBigNumber(view, locator + 8);

  if (
    record + 56 > view.byteLength ||
    view.getUint32(record, true) !== ZIP64_END_SIGNATURE
  ) {
    throw unreadable("The zip package's ZIP64 record is damaged.");
  }

  return {
    count: readBigNumber(view, record + 32),
    offset: readBigNumber(view, record + 48),
  };
}

/** Sizes from a ZIP64 extra field, for the 32-bit fields that are at their maximum. */
function zip64Sizes(
  view: DataView,
  extraStart: number,
  extraEnd: number,
  declared: { compressed: number; uncompressed: number },
): { compressed: number; uncompressed: number } {
  let at = extraStart;

  while (at + 4 <= extraEnd) {
    const id = view.getUint16(at, true);
    const size = view.getUint16(at + 2, true);
    let field = at + 4;

    if (id === ZIP64_EXTRA_ID) {
      let { compressed, uncompressed } = declared;

      if (uncompressed === MAX_UINT32 && field + 8 <= extraEnd) {
        uncompressed = readBigNumber(view, field);
        field += 8;
      }

      if (compressed === MAX_UINT32 && field + 8 <= extraEnd) {
        compressed = readBigNumber(view, field);
      }

      return { compressed, uncompressed };
    }

    at += 4 + size;
  }

  return declared;
}

/**
 * True for a name that could climb out of the package or means something
 * else on Windows: absolute, with a backslash, a drive colon, a NUL, or a
 * `..` part.
 */
export function isUnsafeEntryName(name: string): boolean {
  if (name === "" || name.startsWith("/")) return true;

  if (name.includes("\\") || name.includes(":") || name.includes("\u0000"))
    return true;

  return name.split("/").includes("..");
}

function readEntry(
  view: DataView,
  bytes: Uint8Array,
  at: number,
): { entry: ZipEntryRecord; next: number } {
  if (
    at + ENTRY_HEADER_BYTES > view.byteLength ||
    view.getUint32(at, true) !== ENTRY_SIGNATURE
  ) {
    throw unreadable("The zip package's directory is damaged.");
  }

  const flags = view.getUint16(at + 8, true);
  const method = view.getUint16(at + 10, true);
  const nameLength = view.getUint16(at + 28, true);
  const extraLength = view.getUint16(at + 30, true);
  const commentLength = view.getUint16(at + 32, true);
  const nameStart = at + ENTRY_HEADER_BYTES;
  const extraStart = nameStart + nameLength;
  const next = extraStart + extraLength + commentLength;

  if (next > view.byteLength)
    throw unreadable("The zip package's directory is cut short.");

  if (hasFlag(flags, FLAG_ENCRYPTED))
    throw unreadable("The zip package is encrypted.");

  if (method !== METHOD_STORED && method !== METHOD_DEFLATE) {
    throw unreadable("The zip package uses an unsupported compression method.");
  }

  const decoder = new TextDecoder(
    hasFlag(flags, FLAG_UTF8) ? "utf8" : "latin1",
  );

  const name = decoder.decode(bytes.subarray(nameStart, extraStart));

  const sizes = zip64Sizes(view, extraStart, extraStart + extraLength, {
    compressed: view.getUint32(at + 20, true),
    uncompressed: view.getUint32(at + 24, true),
  });

  return {
    entry: {
      name,
      directory: name.endsWith("/"),
      compressedSize: sizes.compressed,
      uncompressedSize: sizes.uncompressed,
    },
    next,
  };
}

/** Checks one entry's name and compression ratio. */
function checkEntry(entry: ZipEntryRecord, limits: ZipLimits): void {
  if (isUnsafeEntryName(entry.name))
    throw unreadable("A zip entry has an unsafe name.");

  if (
    entry.uncompressedSize >= limits.ratioFloorBytes &&
    entry.uncompressedSize >
      limits.maxCompressionRatio * Math.max(1, entry.compressedSize)
  ) {
    throw tooBig("compression-ratio");
  }
}

/**
 * The entries of a zip package, after checking the package against the
 * limits. Throws `OfficePreviewError`: `too-big` for too many entries, too
 * many declared bytes or a bomb's compression ratio; `unreadable` for a
 * damaged, encrypted or oddly compressed package, an unsafe name or a
 * repeated one.
 */
export function readZipDirectory(
  bytes: Uint8Array,
  limits: ZipLimits = DEFAULT_ZIP_LIMITS,
): readonly ZipEntryRecord[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const directory = locateDirectory(view);

  if (directory.count > limits.maxEntries) throw tooBig("entries");

  const entries: ZipEntryRecord[] = [];
  const names = new Set<string>();
  let declared = 0;
  let at = directory.offset;

  for (let index = 0; index < directory.count; index++) {
    const { entry, next } = readEntry(view, bytes, at);

    checkEntry(entry, limits);

    if (names.has(entry.name)) throw unreadable("A zip entry is repeated.");

    names.add(entry.name);
    declared += entry.uncompressedSize;

    if (declared > limits.maxExpandedBytes) throw tooBig("expanded");

    entries.push(entry);
    at = next;
  }

  return entries;
}
