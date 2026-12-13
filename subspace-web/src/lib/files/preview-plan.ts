import {
  baseContentType,
  fileCategory,
  hasPdfSignature,
  hasZipSignature,
  isImageType,
  isSvgType,
  officeFormat,
} from "./file-kind.ts";

/**
 * How the file viewer shows a file, and when a file is too big to preview.
 * Two decisions: `planPreview` before fetching (a type the viewer cannot
 * show needs no bytes until Download), and `choosePreview` after, from the
 * served type, name, size and first bytes.
 */

const KIB = 1024;
const MIB = KIB * KIB;

/**
 * Image thumbnails fetch a file only up to this size; a bigger image, or
 * one of unknown size, keeps its type card until it is opened. The API
 * accepts files up to 10,000,000 bytes.
 */
export const THUMBNAIL_MAX_BYTES = 3 * MIB;

/** The viewer shows this much of a text or Markdown file, and says when there is more. */
export const TEXT_PREVIEW_MAX_BYTES = 512 * KIB;

/**
 * Word and Excel files bigger than this show a file card, not a preview.
 * It sits above the API's upload limit, so it only stops odd files.
 */
export const OFFICE_PREVIEW_MAX_BYTES = 15 * MIB;

/** Why the viewer shows a file card with Download instead of a preview. */
export type PreviewCardReason =
  | "no-pdf-viewer"
  | "too-big"
  | "unreadable"
  | "unsupported";

/** What the viewer shows for a fetched file. */
export type PreviewChoice =
  | { readonly kind: "card"; readonly reason: PreviewCardReason }
  | { readonly kind: "docx" }
  | {
      readonly kind: "image";
      /** The image type to show it as; the bytes should be re-typed to it. */
      readonly contentType: string;
      /** SVG shows only through a `data:` URL, never an object URL. */
      readonly svg: boolean;
    }
  | { readonly kind: "markdown"; readonly truncated: boolean }
  | { readonly kind: "mermaid"; readonly truncated: boolean }
  | { readonly kind: "pdf" }
  | { readonly kind: "text"; readonly truncated: boolean }
  | { readonly kind: "xlsx" };

/** What the viewer knows about a file before fetching it. */
export interface FileFacts {
  /** The type the API gave, or `null` for a file only a link names. */
  readonly contentType: string | null;
  readonly fileName: string;
  /** `null` when unknown, as for a file linked from Markdown. */
  readonly sizeBytes: number | null;
}

/** What the viewer knows once the bytes have arrived. */
export interface ServedFile {
  /** The API's type for the file, else the response's. */
  readonly contentType: string | null;
  /** The name from `Content-Disposition`, else the file's own. The served name wins over a link's text. */
  readonly fileName: string;
  readonly sizeBytes: number;
  /** At least the first `SIGNATURE_BYTES` bytes of the file. */
  readonly leadingBytes: Uint8Array;
  /**
   * `navigator.pdfViewerEnabled`. Only `false` counts: some phones have no
   * PDF viewer and would show an empty frame.
   */
  readonly pdfViewerEnabled?: boolean | undefined;
}

/** True when the viewer may be able to preview a file of this type and name. */
export function isPreviewable(
  contentType: string | null,
  fileName: string,
): boolean {
  const category = fileCategory(contentType, fileName);

  return (
    category === "image" ||
    category === "pdf" ||
    category === "markdown" ||
    category === "mermaid" ||
    category === "text" ||
    officeFormat(contentType, fileName) !== null
  );
}

/**
 * Whether to fetch a file before showing it. A known type the viewer cannot
 * show, and an Office file known to be past the size limit, go straight to
 * a card; everything else, including a file whose type is not known yet, is
 * fetched.
 */
export function planPreview(
  file: FileFacts,
):
  | { readonly fetch: true }
  | { readonly fetch: false; readonly reason: PreviewCardReason } {
  if (
    file.contentType !== null &&
    !isPreviewable(file.contentType, file.fileName)
  ) {
    return { fetch: false, reason: "unsupported" };
  }

  if (
    officeFormat(file.contentType, file.fileName) !== null &&
    file.sizeBytes !== null &&
    file.sizeBytes > OFFICE_PREVIEW_MAX_BYTES
  ) {
    return { fetch: false, reason: "too-big" };
  }

  return { fetch: true };
}

function card(reason: PreviewCardReason): PreviewChoice {
  return { kind: "card", reason };
}

function choosePdf(file: ServedFile): PreviewChoice {
  if (file.pdfViewerEnabled === false) return card("no-pdf-viewer");

  // Whatever the type says, only bytes that start like a PDF show as one.
  return hasPdfSignature(file.leadingBytes)
    ? { kind: "pdf" }
    : card("unsupported");
}

function chooseOffice(file: ServedFile): PreviewChoice {
  const format = officeFormat(file.contentType, file.fileName);

  if (format === null) return card("unsupported");

  if (file.sizeBytes > OFFICE_PREVIEW_MAX_BYTES) return card("too-big");

  if (!hasZipSignature(file.leadingBytes)) return card("unreadable");

  return { kind: format };
}

/**
 * What the viewer shows for a fetched file.
 *
 * - Images only when the type says `image/…`: a file only its name calls an
 *   image gets the unsupported card, even if it is one.
 * - PDFs only when the bytes start `%PDF-`, and a card where the browser has
 *   no PDF viewer.
 * - `.docx` and `.xlsx` within the size limit, as zip packages; the zip and
 *   sheet limits are checked as they are read (see `lib/office`).
 * - Text and Markdown, cut at `TEXT_PREVIEW_MAX_BYTES`.
 */
export function choosePreview(file: ServedFile): PreviewChoice {
  const category = fileCategory(file.contentType, file.fileName);

  switch (category) {
    case "image": {
      if (!isImageType(file.contentType)) return card("unsupported");

      return {
        kind: "image",
        contentType: baseContentType(file.contentType),
        svg: isSvgType(file.contentType),
      };
    }

    case "pdf": {
      return choosePdf(file);
    }

    case "spreadsheet":
    case "word": {
      return chooseOffice(file);
    }

    case "markdown":
    case "mermaid":
    case "text": {
      return {
        kind: category,
        truncated: file.sizeBytes > TEXT_PREVIEW_MAX_BYTES,
      };
    }

    case "document":
    case "other":
    case "slides": {
      return card("unsupported");
    }
  }
}

/** True when a thumbnail may fetch the file to show a small preview. */
export function canThumbnail(
  contentType: string | null | undefined,
  sizeBytes: number | null,
): boolean {
  return (
    isImageType(contentType) &&
    sizeBytes !== null &&
    sizeBytes <= THUMBNAIL_MAX_BYTES
  );
}

/** The file card's explanation for each reason. */
export const PREVIEW_CARD_MESSAGES: Readonly<
  Record<PreviewCardReason, string>
> = {
  "no-pdf-viewer":
    "This browser can't show PDFs inside a page. Download it to open it.",
  "too-big":
    "This file is too big to preview here. Download it to open it in its own app.",
  unreadable:
    "Subspace couldn't read this file to preview it. Download it to open it in its own app.",
  unsupported:
    "Subspace can't show this type of file. Download it to open it in its own app.",
};
