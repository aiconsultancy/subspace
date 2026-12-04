import { OFFICE_PREVIEW_MAX_BYTES } from "@/lib/files/preview-plan.ts";
import { PreviewLoadError, tooBig, unreadable } from "./errors.ts";
import { DEFAULT_ZIP_LIMITS, readZipDirectory } from "./zip-directory.ts";

import type { ZipEntryRecord, ZipLimits } from "./zip-directory.ts";
import type JSZip from "jszip";

/**
 * Opens a Word or Excel file (an OOXML zip package) for preview, on top of
 * JSZip, within the limits: the file size, then the central directory's
 * entry count, declared sizes, compression ratios and names (see
 * `zip-directory.ts`), and then, as every part inflates, the real bytes
 * against one budget shared by every read. A package that lies about its
 * sizes still stops at the budget.
 *
 * JSZip loads only when a file needs it, as its own chunk; a failed load is
 * a `PreviewLoadError`, which is worth trying again.
 */

/** What a chunk handler returns to stop reading an entry early. */
export const STOP_READING = "stop";

/** Reads one inflated chunk; return `STOP_READING` to stop early. */
export type ChunkHandler = (chunk: Uint8Array) => typeof STOP_READING | void;

export interface OpenOfficeZipOptions {
  /** The package limits; the defaults match the API's upload checks. */
  readonly limits?: ZipLimits;
  /** The biggest file to open at all. */
  readonly maxFileBytes?: number;
  /** Loads JSZip; replaceable so tests can make the load fail. */
  readonly loadJsZip?: () => Promise<typeof JSZip>;
}

/** Loads JSZip as its own chunk. */
export async function loadJsZip(): Promise<typeof JSZip> {
  const module = await import("jszip");

  return module.default;
}

/** A stream of one entry's inflated bytes. */
interface ZipStream {
  on: ((event: "data", listener: (chunk: Uint8Array) => void) => ZipStream) &
    ((event: "end", listener: () => void) => ZipStream) &
    ((event: "error", listener: (error: Error) => void) => ZipStream);
  pause: () => ZipStream;
  resume: () => ZipStream;
}

// JSZip documents `internalStream`, but its typings leave it out.
declare module "jszip" {
  interface JSZipObject {
    internalStream: (type: "uint8array") => ZipStream;
  }
}

/** A package opened for preview, sharing one budget of inflated bytes across reads. */
export class OfficeZip {
  /** The entries as the central directory declares them. */
  public readonly records: readonly ZipEntryRecord[];
  private readonly entries = new Map<string, JSZip.JSZipObject>();
  private readonly folded = new Map<string, string>();
  private readonly budget: number;
  private expanded = 0;

  public constructor(
    zip: JSZip,
    records: readonly ZipEntryRecord[],
    budget: number,
  ) {
    this.records = records;
    this.budget = budget;

    for (const entry of Object.values(zip.files)) {
      if (entry.dir) continue;

      this.entries.set(entry.name, entry);

      const key = entry.name.toLowerCase();

      if (!this.folded.has(key)) this.folded.set(key, entry.name);
    }
  }

  /** Every file's path, as the package names it. */
  public get paths(): readonly string[] {
    return [...this.entries.keys()];
  }

  /** The bytes inflated so far, by every read. */
  public get expandedBytes(): number {
    return this.expanded;
  }

  /** The package's own name for a path: exact, else ignoring case (writers differ). */
  public resolve(path: string): string | null {
    if (this.entries.has(path)) return path;

    return this.folded.get(path.toLowerCase()) ?? null;
  }

  public has(path: string): boolean {
    return this.resolve(path) !== null;
  }

  /** An entry's text, as UTF-8. */
  public async text(path: string): Promise<string> {
    const decoder = new TextDecoder("utf-8");
    const parts: string[] = [];

    await this.read(path, (chunk) => {
      parts.push(decoder.decode(chunk, { stream: true }));
    });
    parts.push(decoder.decode());

    return parts.join("");
  }

  /**
   * Inflates an entry chunk by chunk, counting every byte against the
   * budget; past it, the read fails with the `expanded` limit. The handler
   * can stop early, and an error it throws ends the read.
   */
  public async read(path: string, onChunk: ChunkHandler): Promise<void> {
    const name = this.resolve(path);
    const entry = name === null ? undefined : this.entries.get(name);

    if (entry === undefined) throw unreadable(`The file has no ${path}.`);

    const { promise, resolve, reject } = Promise.withResolvers<undefined>();
    const stream = entry.internalStream("uint8array");
    let done = false;

    const finish = (error?: unknown) => {
      if (done) return;

      done = true;
      stream.pause();

      if (error === undefined) resolve(undefined);
      else reject(error);
    };

    stream
      .on("data", (chunk) => {
        if (done) return;

        this.expanded += chunk.length;

        if (this.expanded > this.budget) {
          finish(tooBig("expanded"));

          return;
        }

        try {
          if (onChunk(chunk) === STOP_READING) finish();
        } catch (error) {
          finish(error);
        }
      })
      .on("error", (error) => {
        finish(
          unreadable(
            `The file's ${path} could not be inflated: ${error.message}`,
          ),
        );
      })
      .on("end", () => {
        finish();
      });
    stream.resume();

    return promise;
  }
}

/** The data a preview opens: a file's blob or its bytes. */
export type OfficeData = ArrayBuffer | Blob | Uint8Array;

/**
 * The bytes of a blob or buffer. Checked by shape, not `instanceof`, so a
 * buffer made in another realm (a frame, a worker's message) still counts.
 */
export async function toBytes(data: OfficeData): Promise<Uint8Array> {
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }

  if ("arrayBuffer" in data) return new Uint8Array(await data.arrayBuffer());

  return new Uint8Array(data);
}

function sizeOf(data: OfficeData): number {
  return "arrayBuffer" in data ? data.size : data.byteLength;
}

/** Refuses a file past the preview's size limit, before anything reads it. */
export function checkFileSize(
  data: OfficeData,
  maxFileBytes: number = OFFICE_PREVIEW_MAX_BYTES,
): void {
  if (sizeOf(data) > maxFileBytes) throw tooBig("size");
}

/**
 * Opens a Word or Excel file for preview, refusing one past the size,
 * entry, declared-size or ratio limits, or with unsafe names, before
 * anything inflates.
 */
export async function openOfficeZip(
  data: OfficeData,
  options: OpenOfficeZipOptions = {},
): Promise<OfficeZip> {
  const limits = options.limits ?? DEFAULT_ZIP_LIMITS;

  checkFileSize(data, options.maxFileBytes);

  const bytes = await toBytes(data);
  const records = readZipDirectory(bytes, limits);
  let Zip: typeof JSZip;

  try {
    Zip = await (options.loadJsZip ?? loadJsZip)();
  } catch (error) {
    throw new PreviewLoadError(error);
  }

  let zip: JSZip;

  try {
    zip = await Zip.loadAsync(bytes);
  } catch {
    throw unreadable("The zip package could not be opened.");
  }

  return new OfficeZip(zip, records, limits.maxExpandedBytes);
}
