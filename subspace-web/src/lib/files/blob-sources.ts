import { DEFAULT_DOWNLOAD_NAME } from "./download-name.ts";
import { PDF_TYPE, SIGNATURE_BYTES, hasPdfSignature } from "./file-kind.ts";
import { TEXT_PREVIEW_MAX_BYTES } from "./preview-plan.ts";

/**
 * Turns fetched bytes into things the page can show or save safely:
 *
 * - a PDF's bytes are re-typed `application/pdf`, and only when they start
 *   like a PDF, so a frame can only ever show them as a PDF;
 * - SVG becomes a `data:` URL, because an SVG object URL opened in its own
 *   tab would run as a page from the app's origin and a `data:` URL cannot;
 * - downloads are typed `application/octet-stream`, so they never open as a
 *   page;
 * - text is decoded as UTF-8, up to the preview limit.
 */

const DOWNLOAD_TYPE = "application/octet-stream";

/** How long a download's object URL lives after the click. */
const DOWNLOAD_URL_LIFETIME_MS = 1000;

/** The first `count` bytes of a blob. */
export async function leadingBytes(
  blob: Blob,
  count: number = SIGNATURE_BYTES,
): Promise<Uint8Array> {
  return new Uint8Array(await blob.slice(0, count).arrayBuffer());
}

/** The same bytes with another type (the blob itself when it already has it). */
export function retype(blob: Blob, type: string): Blob {
  return blob.type === type ? blob : new Blob([blob], { type });
}

/** The bytes typed `application/pdf`, or `null` when they do not start like a PDF. */
export async function pdfBlob(blob: Blob): Promise<Blob | null> {
  return hasPdfSignature(await leadingBytes(blob))
    ? retype(blob, PDF_TYPE)
    : null;
}

/** The bytes typed as a download, so their object URL can never open as a page. */
export function downloadBlob(blob: Blob): Blob {
  return retype(blob, DOWNLOAD_TYPE);
}

/** Base64 of some bytes, in slices small enough for `String.fromCodePoint`. */
function base64(bytes: Uint8Array): string {
  const slice = 32_768;
  let binary = "";

  for (let start = 0; start < bytes.length; start += slice) {
    binary += String.fromCodePoint(...bytes.subarray(start, start + slice));
  }

  return btoa(binary);
}

/** A `data:` URL of the bytes with the given type, as SVG must be shown. */
export async function dataUrl(blob: Blob, type: string): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());

  return `data:${type};base64,${base64(bytes)}`;
}

/** The start of a text file, up to `maxBytes`, as UTF-8, and whether it was cut. */
export async function readTextPreview(
  blob: Blob,
  maxBytes: number = TEXT_PREVIEW_MAX_BYTES,
): Promise<{ readonly text: string; readonly truncated: boolean }> {
  const truncated = blob.size > maxBytes;

  const bytes = await (
    truncated ? blob.slice(0, maxBytes) : blob
  ).arrayBuffer();

  // A cut can fall inside a character; the decoder replaces the partial one.
  return { text: new TextDecoder("utf-8").decode(bytes), truncated };
}

export interface SaveBlobOptions {
  readonly document?: Document;
  readonly createUrl?: (blob: Blob) => string;
  readonly revokeUrl?: (url: string) => void;
}

/**
 * Saves bytes as a file through a temporary `<a download>`. The bytes are
 * typed as a download, and the name should come from `safeDownloadName`.
 */
export function saveBlob(
  blob: Blob,
  fileName: string,
  options: SaveBlobOptions = {},
): void {
  const target = options.document ?? document;

  const createUrl =
    options.createUrl ?? ((value: Blob) => URL.createObjectURL(value));

  const revokeUrl =
    options.revokeUrl ??
    ((url: string) => {
      URL.revokeObjectURL(url);
    });

  const url = createUrl(downloadBlob(blob));
  const link = target.createElement("a");

  link.href = url;
  link.download = fileName === "" ? DEFAULT_DOWNLOAD_NAME : fileName;
  link.rel = "noopener";
  target.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => {
    revokeUrl(url);
  }, DOWNLOAD_URL_LIFETIME_MS);
}
