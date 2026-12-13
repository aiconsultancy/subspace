import { baseContentType, fileExtension } from "./file-kind.ts";

/**
 * File names that are safe to show and to save. A name from the API, a link
 * or a header may hold folder parts, control characters or bidirectional
 * controls that make `invoice\u202Efdp.exe` read as "invoiceexe.pdf"; these
 * helpers remove them.
 */

/** The last C0 control character, U+001F. */
const LAST_C0 = 31;

/** DEL (U+007F), then the C1 control characters up to U+009F. */
const FIRST_C1 = 127;
const LAST_C1 = 159;

/**
 * The bidirectional controls: the Arabic letter mark, the left-to-right and
 * right-to-left marks, the embeddings and overrides, and the isolates.
 */
const BIDI_CONTROLS: ReadonlySet<string> = new Set(
  Array.from(
    "\u061C\u200E\u200F\u202A\u202B\u202C\u202D\u202E\u2066\u2067\u2068\u2069",
  ),
);

/** True for a control or bidirectional control character. */
export function isUnsafeNameCharacter(character: string): boolean {
  const code = character.codePointAt(0) ?? 0;

  return (
    code <= LAST_C0 ||
    (code >= FIRST_C1 && code <= LAST_C1) ||
    BIDI_CONTROLS.has(character)
  );
}

/** Characters Windows refuses in a file name, beyond the controls above. */
const WINDOWS_RESERVED_CHARACTERS = /[<>:"|?*]/gu;

/** Device names Windows reserves, with or without an extension (`con.txt`). */
const WINDOWS_DEVICE_NAMES = /^(?:aux|com[0-9]|con|lpt[0-9]|nul|prn)$/iu;

/** Room for the name within the 255 bytes most file systems allow, in characters. */
const MAX_NAME_LENGTH = 180;

/** The name a download gets when nothing better is known. */
export const DEFAULT_DOWNLOAD_NAME = "download";

/** A name without control or bidirectional control characters, trimmed, to show or save. */
export function cleanFileName(name: string): string {
  return Array.from(name)
    .filter((character) => !isUnsafeNameCharacter(character))
    .join("")
    .trim();
}

/**
 * The last part of a path, cleaned: `../reports/plan.pdf` and
 * `C:\reports\plan.pdf` give `plan.pdf`. Returns `null` for nothing left,
 * `.` or `..`.
 */
export function bareFileName(name: string | null | undefined): string | null {
  const parts = cleanFileName(name ?? "").split(/[/\\]/u);
  const last = parts.at(-1)?.trim() ?? "";

  if (last === "" || last === "." || last === "..") return null;

  return last;
}

/** The extension to add to a name of each type that has none. */
const TYPE_EXTENSIONS: Readonly<Record<string, string>> = {
  "application/pdf": "pdf",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation":
    "pptx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
    "docx",
  "image/avif": "avif",
  "image/bmp": "bmp",
  "image/gif": "gif",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/svg+xml": "svg",
  "image/webp": "webp",
  "text/markdown": "md",
  "text/vnd.mermaid": "mmd",
  "text/plain": "txt",
};

/**
 * The name with an extension for its type when it has none, so the computer
 * opens the saved file in the right app: `plan` served as a PDF becomes
 * `plan.pdf`. A name that already has an extension is left as it is, since
 * the API serves many kinds of text (`notes.text`, `deploy.yaml`, `main.ts`)
 * as `text/plain`; so is a name whose type has no known extension.
 */
export function withExtension(
  fileName: string,
  contentType: string | null | undefined,
): string {
  const extension = TYPE_EXTENSIONS[baseContentType(contentType)];

  if (extension === undefined || fileExtension(fileName) !== "")
    return fileName;

  return `${fileName}.${extension}`;
}

/** Shortens a long name, keeping its extension. */
function shorten(name: string): string {
  const characters = Array.from(name);

  if (characters.length <= MAX_NAME_LENGTH) return name;

  const extension = fileExtension(name);
  const suffix = extension === "" ? "" : `.${extension}`;
  const stem = characters.slice(0, MAX_NAME_LENGTH - suffix.length).join("");

  return `${stem.trimEnd()}${suffix}`;
}

/**
 * A name to save a file under on any common system: the bare name (no
 * folders), without control, bidirectional or Windows-reserved characters,
 * no trailing dots or spaces, a Windows device name (`CON`, `nul.txt`)
 * prefixed with `_`, at most 180 characters, and with an extension for
 * `contentType` when it lacks one. Falls back to `download`.
 */
export function safeDownloadName(
  name: string | null | undefined,
  contentType: string | null | undefined = null,
): string {
  const bare = bareFileName(name) ?? "";

  const replaced = bare
    .replaceAll(WINDOWS_RESERVED_CHARACTERS, "_")
    .replace(/[. ]+$/u, "");

  const [stem = ""] = replaced.split(".");

  const named = WINDOWS_DEVICE_NAMES.test(stem.trim())
    ? `_${replaced}`
    : replaced;

  const chosen = named === "" ? DEFAULT_DOWNLOAD_NAME : named;

  return shorten(withExtension(chosen, contentType));
}
