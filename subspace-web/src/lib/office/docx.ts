import { tooBig } from "./errors.ts";
import { checkFileSize, openOfficeZip, toBytes } from "./office-zip.ts";

import type {
  OfficeData,
  OfficeZip,
  OpenOfficeZipOptions,
} from "./office-zip.ts";

/**
 * Prepares a Word document (`.docx`) for the viewer, which draws it with
 * docx-preview. This module does not load docx-preview: the UI does, lazily.
 * It checks the package against the preview limits (unzipping every entry
 * once, counted) and gives the options docx-preview must be called with.
 */

/** Inflated XML bytes allowed across all parts before the renderer builds the page. */
export const WORD_MAX_XML_BYTES = 15_000_000;

/** Adds one entry's bytes to `counted` if it is XML, failing past `maxXmlBytes`. */
async function countXmlEntry(
  zip: OfficeZip,
  path: string,
  counted: number,
  maxXmlBytes: number,
): Promise<number> {
  const decoder = new TextDecoder("utf-8");
  let isXml: boolean | null = null;
  let waiting = 0;
  let total = counted;

  await zip.read(path, (chunk) => {
    if (isXml === false) return;

    waiting += chunk.length;

    if (isXml === null) {
      const first = decoder.decode(chunk, { stream: true }).trimStart()[0];

      if (first === undefined) return;

      isXml = first === "<";

      if (!isXml) return;
    }

    total += waiting;
    waiting = 0;

    if (total > maxXmlBytes) throw tooBig("word-xml");
  });

  return total;
}

/** Counts the entries from `index` on, one at a time, against the shared budget. */
async function checkFrom(
  zip: OfficeZip,
  maxXmlBytes: number,
  index: number,
  counted: number,
): Promise<void> {
  const path = zip.paths[index];

  if (path === undefined) return;

  const total = await countXmlEntry(zip, path, counted, maxXmlBytes);

  await checkFrom(zip, maxXmlBytes, index + 1, total);
}

/**
 * Counts the XML bytes of every entry, refusing a package past the limit.
 * The renderer follows relationships, so an entry counts as XML by its
 * first character, not its name.
 */
export async function checkWordPackage(
  zip: OfficeZip,
  maxXmlBytes: number = WORD_MAX_XML_BYTES,
): Promise<void> {
  await checkFrom(zip, maxXmlBytes, 0, 0);
}

/** A Word document that passed the checks, ready for docx-preview. */
export interface WordDocument {
  readonly bytes: Uint8Array;
}

/** Opens a `.docx` within the preview limits and checks its XML size. */
export async function prepareWord(
  data: OfficeData,
  options: OpenOfficeZipOptions = {},
): Promise<WordDocument> {
  checkFileSize(data, options.maxFileBytes);

  // Read once: the zip opens these bytes, and the renderer gets them too.
  const bytes = await toBytes(data);

  await checkWordPackage(await openOfficeZip(bytes, options));

  return { bytes };
}

/** The docx-preview options the viewer uses, named as docx-preview names them. */
export interface DocxRenderOptions {
  readonly inWrapper: boolean;
  readonly breakPages: boolean;
  readonly ignoreFonts: boolean;
  readonly useBase64URL: boolean;
  readonly renderAltChunks: boolean;
  readonly renderComments: boolean;
  readonly renderChanges: boolean;
  readonly experimental: boolean;
}

/**
 * Pass these to docx-preview's `renderAsync`.
 *
 * - `ignoreFonts`: the content security policy refuses embedded fonts anyway.
 * - `useBase64URL`: images as `data:` URLs, which the sanitiser allows, and
 *   no object URLs to revoke.
 * - `renderAltChunks: false`: an altChunk is arbitrary HTML that
 *   docx-preview would show in a nested frame.
 * - No comments, tracked changes or experimental features.
 */
export const DOCX_RENDER_OPTIONS: DocxRenderOptions = {
  inWrapper: true,
  breakPages: true,
  ignoreFonts: true,
  useBase64URL: true,
  renderAltChunks: false,
  renderComments: false,
  renderChanges: false,
  experimental: false,
};
