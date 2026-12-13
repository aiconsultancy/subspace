/**
 * What kind of file something is, from its content type, its name and, where
 * the type matters for safety, its first bytes. No DOM and no framework.
 *
 * Images are judged by type alone: a file only its name calls an image is not
 * shown as one. PDFs and Office files are also checked by their bytes before
 * they are previewed (see `preview-plan.ts`).
 */

/** How a file shows in the viewer and on its thumbnail. */
export type FileCategory =
  | "document"
  | "image"
  | "markdown"
  | "mermaid"
  | "other"
  | "pdf"
  | "slides"
  | "spreadsheet"
  | "text"
  | "word";

/** The Office formats the viewer previews. */
export type OfficeFormat = "docx" | "xlsx";

export const PDF_TYPE = "application/pdf";

export const DOCX_TYPE =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

export const XLSX_TYPE =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export const PPTX_TYPE =
  "application/vnd.openxmlformats-officedocument.presentationml.presentation";

export const MERMAID_TYPE = "text/vnd.mermaid";

export const SVG_TYPE = "image/svg+xml";
const GENERIC_TYPE = "application/octet-stream";

/** Image types a browser shows in `<img>`. */
const IMAGE_TYPES: ReadonlySet<string> = new Set([
  "image/avif",
  "image/bmp",
  "image/gif",
  "image/jpeg",
  "image/png",
  SVG_TYPE,
  "image/webp",
]);

/** Older names for JPEG that some clients still send. */
const TYPE_ALIASES: Readonly<Record<string, string>> = {
  "image/jpg": "image/jpeg",
  "image/pjpeg": "image/jpeg",
};

const OFFICE_TYPES: Readonly<Record<string, FileCategory>> = {
  "application/msword": "word",
  "application/vnd.ms-excel": "spreadsheet",
  "application/vnd.ms-powerpoint": "slides",
  [DOCX_TYPE]: "word",
  [PPTX_TYPE]: "slides",
  [XLSX_TYPE]: "spreadsheet",
};

const MARKDOWN_TYPES: ReadonlySet<string> = new Set([
  "text/markdown",
  "text/x-markdown",
]);

const MARKDOWN_EXTENSIONS: ReadonlySet<string> = new Set(["markdown", "md"]);

/** Categories by extension, used only when the type is missing or generic. */
const EXTENSION_CATEGORIES: Readonly<Record<string, FileCategory>> = {
  avif: "image",
  bmp: "image",
  csv: "text",
  doc: "word",
  docx: "word",
  gif: "image",
  jpeg: "image",
  jpg: "image",
  markdown: "markdown",
  md: "markdown",
  mermaid: "mermaid",
  mmd: "mermaid",
  pdf: "pdf",
  png: "image",
  ppt: "slides",
  pptx: "slides",
  svg: "image",
  webp: "image",
  xls: "spreadsheet",
  xlsx: "spreadsheet",
};

/** Plain text and source code, shown as text. */
const TEXT_EXTENSIONS: ReadonlySet<string> = new Set([
  "cfg",
  "cjs",
  "conf",
  "cs",
  "csproj",
  "css",
  "env",
  "go",
  "hcl",
  "html",
  "ini",
  "java",
  "js",
  "json",
  "jsx",
  "kt",
  "log",
  "mjs",
  "ps1",
  "py",
  "rs",
  "scss",
  "sh",
  "sql",
  "tf",
  "tfvars",
  "toml",
  "ts",
  "tsx",
  "txt",
  "xml",
  "yaml",
  "yml",
]);

/**
 * The lower-case extension of a file name, or `""` when it has none. Only
 * one to ten letters or digits count, so `notes.` and `archive.tar-old`
 * have none.
 */
export function fileExtension(fileName: string): string {
  const match = /\.([a-z0-9]{1,10})$/iu.exec(fileName.trim());

  return match?.[1]?.toLowerCase() ?? "";
}

/**
 * A content type without parameters, in lower case, with JPEG's older names
 * read as `image/jpeg`: `Text/Plain; charset=utf-8` gives `text/plain`.
 */
export function baseContentType(
  contentType: string | null | undefined,
): string {
  const [type = ""] = (contentType ?? "").split(";");
  const base = type.trim().toLowerCase();

  return TYPE_ALIASES[base] ?? base;
}

/** True when a type says nothing about the content: missing or `application/octet-stream`. */
export function isGenericType(contentType: string | null | undefined): boolean {
  const type = baseContentType(contentType);

  return type === "" || type === GENERIC_TYPE;
}

/** True for an image type the browser shows in `<img>`. */
export function isImageType(contentType: string | null | undefined): boolean {
  return IMAGE_TYPES.has(baseContentType(contentType));
}

/** True for SVG, which must only ever show through a `data:` URL. */
export function isSvgType(contentType: string | null | undefined): boolean {
  return baseContentType(contentType) === SVG_TYPE;
}

/**
 * How a file shows, from its content type, or from its extension when the
 * type is missing or generic. A specific type the app does not know is
 * `other`, whatever the name says. `text/*` and JSON are text, or Markdown
 * when the name ends `.md` or `.markdown`.
 */
export function fileCategory(
  contentType: string | null | undefined,
  fileName: string,
): FileCategory {
  const type = baseContentType(contentType);
  const extension = fileExtension(fileName);

  if (IMAGE_TYPES.has(type)) return "image";

  if (type === PDF_TYPE) return "pdf";

  if (
    type === MERMAID_TYPE ||
    (type === "text/plain" && EXTENSION_CATEGORIES[extension] === "mermaid")
  )
    return "mermaid";

  if (MARKDOWN_TYPES.has(type)) return "markdown";

  const office = OFFICE_TYPES[type];

  if (office !== undefined) return office;

  if (type.startsWith("text/") || type === "application/json") {
    return MARKDOWN_EXTENSIONS.has(extension) ? "markdown" : "text";
  }

  if (!isGenericType(type)) return "other";

  const byExtension = EXTENSION_CATEGORIES[extension];

  if (byExtension !== undefined) return byExtension;

  return TEXT_EXTENSIONS.has(extension) ? "text" : "other";
}

/**
 * The Office format the viewer previews, or `null`. Only the OOXML formats
 * (`.docx` and `.xlsx`) preview; the older binary formats and PowerPoint do
 * not. The type decides; the extension counts only when the type is
 * missing or generic.
 */
export function officeFormat(
  contentType: string | null | undefined,
  fileName: string,
): OfficeFormat | null {
  const type = baseContentType(contentType);

  if (type === DOCX_TYPE) return "docx";

  if (type === XLSX_TYPE) return "xlsx";

  if (!isGenericType(type)) return null;

  const extension = fileExtension(fileName);

  return extension === "docx" || extension === "xlsx" ? extension : null;
}

/** What every PDF starts with. */
const PDF_SIGNATURE = "%PDF-";

/** What a zip package (and so every OOXML file) starts with. */
const ZIP_SIGNATURE = "PK\u0003\u0004";

/** How many leading bytes the signature checks need. */
export const SIGNATURE_BYTES = PDF_SIGNATURE.length;

function startsWith(bytes: Uint8Array, signature: string): boolean {
  return Array.from(signature).every(
    (character, index) => bytes[index] === character.codePointAt(0),
  );
}

/** True when the bytes start like a PDF (`%PDF-`). */
export function hasPdfSignature(bytes: Uint8Array): boolean {
  return startsWith(bytes, PDF_SIGNATURE);
}

/** True when the bytes start like a zip package, as `.docx` and `.xlsx` files do. */
export function hasZipSignature(bytes: Uint8Array): boolean {
  return startsWith(bytes, ZIP_SIGNATURE);
}

const CATEGORY_LABELS: Readonly<Record<FileCategory, string>> = {
  document: "Document",
  image: "Image",
  markdown: "Markdown",
  mermaid: "Mermaid diagram",
  other: "File",
  pdf: "PDF",
  slides: "PowerPoint presentation",
  spreadsheet: "Excel workbook",
  text: "Text",
  word: "Word document",
};

/**
 * A short type name for people: "PNG image" ("JPEG image" for `.jpg`, or
 * "Image" without an extension), "PDF", "Word document", "Text".
 */
export function fileTypeLabel(
  category: FileCategory,
  fileName: string,
): string {
  if (category !== "image") return CATEGORY_LABELS[category];

  const extension = fileExtension(fileName);

  if (extension === "") return CATEGORY_LABELS.image;

  return `${extension === "jpg" ? "JPEG" : extension.toUpperCase()} image`;
}

const CATEGORY_BADGES: Readonly<Record<FileCategory, string>> = {
  document: "DOC",
  image: "IMG",
  markdown: "MD",
  mermaid: "MMD",
  other: "FILE",
  pdf: "PDF",
  slides: "PPTX",
  spreadsheet: "XLSX",
  text: "TXT",
  word: "DOCX",
};

/** At most this many characters of an extension show on a badge. */
const BADGE_LENGTH = 5;

/**
 * The badge on a thumbnail: the extension in capitals ("PDF", "DOCX", at
 * most five characters), or for a name without one, the category's
 * ("IMG", "FILE").
 */
export function fileBadge(
  fileName: string,
  contentType: string | null | undefined = null,
): string {
  const extension = fileExtension(fileName);

  if (extension !== "") return extension.toUpperCase().slice(0, BADGE_LENGTH);

  return CATEGORY_BADGES[fileCategory(contentType, fileName)];
}

const KIB = 1024;
const MIB = KIB * KIB;

/** A size for people: "312 bytes", "80 KB", "2.4 MB". */
export function formatFileSize(
  bytes: number,
  { compact = false }: { readonly compact?: boolean } = {},
): string {
  if (bytes < KIB) return `${bytes} bytes`;

  if (bytes < MIB) return `${Math.round(bytes / KIB)} KB`;

  const mebibytes = bytes / MIB;

  return `${mebibytes.toFixed(compact && Number.isInteger(mebibytes) ? 0 : 1)} MB`;
}

/**
 * The line under a file's name: "PNG image · 80 KB", or only the type when
 * the size is not known yet.
 */
export function fileSummary(
  contentType: string | null | undefined,
  fileName: string,
  sizeBytes: number | null,
): string {
  const label = fileTypeLabel(fileCategory(contentType, fileName), fileName);

  return sizeBytes === null ? label : `${label} · ${formatFileSize(sizeBytes)}`;
}

/** The API's issue file paths: images at `media`, any attachment at `attachments`. */
const ISSUE_FILE_PATH = /^\/api\/v1\/issues\/(?:attachments|media)\/[\w-]+$/u;

/**
 * True for a same-origin issue file path, `/api/v1/issues/attachments/<id>`
 * or `/api/v1/issues/media/<id>`, the only API files the app fetches with
 * the bearer token. IDs hold letters, digits, `_` and `-` only.
 */
export function isIssueFileUrl(url: string | null | undefined): url is string {
  return url !== null && url !== undefined && ISSUE_FILE_PATH.test(url);
}

const PROJECT_ATTACHMENT_PATH =
  /^\/api\/v1\/projects\/([\w-]+)\/attachments\/([\w-]+)\/content$/u;

/** Only a relative API file path is eligible for an authenticated project download. */
export function projectAttachmentPath(url: string) {
  const [, reference, attachment] = PROJECT_ATTACHMENT_PATH.exec(url) ?? [];

  return reference && attachment ? { reference, attachment } : null;
}

/** Managed Markdown targets open in the viewer, which fetches the bytes with the current token. */
export function isMarkdownFileUrl(url: string | null): url is string {
  return (
    url !== null && (projectAttachmentPath(url) !== null || isIssueFileUrl(url))
  );
}
