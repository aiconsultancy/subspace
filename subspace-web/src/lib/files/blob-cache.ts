/**
 * Keeps recently fetched issue files in memory, and the object URLs that
 * show them, so a thumbnail and the viewer share one fetch and one URL.
 *
 * Issue files need the bearer token, so `<img src>`, `<iframe src>` and
 * plain links cannot load them: the app fetches the bytes and shows them
 * through object URLs it creates and revokes itself. When the person's
 * access changes, or they sign out, call `clearAll()`: it forgets every
 * file and revokes every URL, so nothing read under the old access shows
 * again. The URL functions are passed in, so the cache works without a DOM.
 */

/** A file's bytes, and the name the API gave it in `Content-Disposition`, if any. */
export interface FileBytes {
  readonly blob: Blob;
  readonly fileName: string | null;
}

/** Creates and revokes object URLs; `URL.createObjectURL` in a browser. */
export interface ObjectUrlFactory {
  create: (blob: Blob) => string;
  revoke: (url: string) => void;
}

/** An object URL in use. Call `release` when it leaves the screen. */
export interface ObjectUrlLease {
  readonly url: string;
  /** Gives the lease back; the URL is revoked when the last lease is released. Safe to call twice. */
  release: () => void;
}

export interface FileBlobCacheOptions {
  /** Most bytes kept in total. */
  readonly maxBytes?: number;
  /** Most files kept. */
  readonly maxFiles?: number;
  /** A file bigger than this is never kept (it is still returned). */
  readonly maxFileBytes?: number;
  readonly urls?: ObjectUrlFactory;
}

const MB = 1_000_000;

/** Recent files kept in memory: 40 MB and 60 files, and no single file over a quarter of that. */
export const BLOB_CACHE_MAX_BYTES = 40 * MB;
export const BLOB_CACHE_MAX_FILES = 60;
export const BLOB_CACHE_MAX_FILE_BYTES = BLOB_CACHE_MAX_BYTES / 4;

/** The browser's object URLs. Only call in a browser. */
export const browserObjectUrls: ObjectUrlFactory = {
  create: (blob) => URL.createObjectURL(blob),
  revoke: (url) => {
    URL.revokeObjectURL(url);
  },
};

interface UrlEntry {
  readonly url: string;
  leases: number;
}

/**
 * An in-memory store of fetched files, least recently used first out, with
 * shared requests and counted object URLs.
 */
export class FileBlobCache {
  private readonly files = new Map<string, FileBytes>();
  private readonly pending = new Map<string, Promise<FileBytes>>();
  private readonly pendingMarkers = new Map<string, symbol>();
  private readonly objectUrls = new Map<string, UrlEntry>();
  private readonly maxBytes: number;
  private readonly maxFiles: number;
  private readonly maxFileBytes: number;
  private readonly urls: ObjectUrlFactory;
  private keptBytes = 0;
  /** Bumped by `clearAll`, so an answer to an older request is not kept. */
  private generation = 0;

  public constructor(options: FileBlobCacheOptions = {}) {
    this.maxBytes = options.maxBytes ?? BLOB_CACHE_MAX_BYTES;
    this.maxFiles = options.maxFiles ?? BLOB_CACHE_MAX_FILES;
    this.maxFileBytes = options.maxFileBytes ?? BLOB_CACHE_MAX_FILE_BYTES;
    this.urls = options.urls ?? browserObjectUrls;
  }

  /** How many files are kept. */
  public get fileCount(): number {
    return this.files.size;
  }

  /** How many bytes are kept. */
  public get byteCount(): number {
    return this.keptBytes;
  }

  /** How many object URLs are live. */
  public get liveUrlCount(): number {
    return this.objectUrls.size;
  }

  /** A kept file, which becomes the most recently used. */
  public get(key: string): FileBytes | undefined {
    const file = this.files.get(key);

    if (file === undefined) return undefined;

    this.files.delete(key);
    this.files.set(key, file);

    return file;
  }

  /** Keeps a file, dropping the least recently used ones past the limits. */
  public put(key: string, file: FileBytes): void {
    this.forget(key);

    if (file.blob.size > this.maxFileBytes) return;

    this.files.set(key, file);
    this.keptBytes += file.blob.size;

    for (const [oldKey, oldFile] of this.files) {
      if (this.keptBytes <= this.maxBytes && this.files.size <= this.maxFiles)
        break;

      this.files.delete(oldKey);
      this.keptBytes -= oldFile.blob.size;
    }
  }

  /** Drops one kept file. Its object URLs stay until released. */
  public forget(key: string): void {
    const file = this.files.get(key);

    if (file === undefined) return;

    this.files.delete(key);
    this.keptBytes -= file.blob.size;
  }

  /**
   * A file from memory, or from `fetcher`. Requests for the same key while
   * one is in flight share it. A failed request is not kept. A request that
   * finishes after `clearAll` still answers its callers, but is not kept.
   */
  public async load(
    key: string,
    fetcher: () => Promise<FileBytes>,
  ): Promise<FileBytes> {
    const kept = this.get(key);

    if (kept !== undefined) return kept;

    const inFlight = this.pending.get(key);

    if (inFlight !== undefined) return inFlight;

    const request = this.fetchAndKeep(key, fetcher, this.generation);

    this.pending.set(key, request);

    return request;
  }

  private async fetchAndKeep(
    key: string,
    fetcher: () => Promise<FileBytes>,
    generation: number,
  ): Promise<FileBytes> {
    // Taken before the fetch starts, so `finally` can tell its own request apart.
    const marker = Symbol(key);

    this.pendingMarkers.set(key, marker);

    try {
      const file = await fetcher();

      if (generation === this.generation) this.put(key, file);

      return file;
    } finally {
      if (this.pendingMarkers.get(key) === marker) {
        this.pendingMarkers.delete(key);
        this.pending.delete(key);
      }
    }
  }

  /**
   * An object URL for `blob` under `key`. Leases for the same key share one
   * URL, revoked when the last is released. Use a key per variant (`<url>`
   * and `<url>#pdf`) when one file is shown with different types.
   */
  public acquireUrl(key: string, blob: Blob): ObjectUrlLease {
    let entry = this.objectUrls.get(key);

    if (entry === undefined) {
      entry = { url: this.urls.create(blob), leases: 0 };
      this.objectUrls.set(key, entry);
    }

    entry.leases += 1;

    const leased = entry;
    let released = false;

    return {
      url: leased.url,
      release: () => {
        if (released) return;

        released = true;
        leased.leases -= 1;

        if (leased.leases <= 0 && this.objectUrls.get(key) === leased) {
          this.revokeUrl(key);
        }
      },
    };
  }

  /** Revokes the object URL under `key` now, whatever its leases. */
  public revokeUrl(key: string): void {
    const entry = this.objectUrls.get(key);

    if (entry === undefined) return;

    this.objectUrls.delete(key);
    this.urls.revoke(entry.url);
  }

  /**
   * Forgets every file and request and revokes every object URL. Call it
   * when access changes and on sign-out.
   */
  public clearAll(): void {
    this.generation += 1;
    this.files.clear();
    this.pending.clear();
    this.pendingMarkers.clear();
    this.keptBytes = 0;

    for (const key of this.objectUrls.keys()) this.revokeUrl(key);
  }
}
