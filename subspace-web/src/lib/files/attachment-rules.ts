/**
 * What the API takes as an issue attachment, checked before a file is sent
 * so a person learns at once why one cannot be added. The API checks a
 * file's name against its type, so the type sent is the one its extension
 * names, whatever the browser guessed.
 */
import {
  DOCX_TYPE,
  PDF_TYPE,
  PPTX_TYPE,
  XLSX_TYPE,
  fileExtension,
  formatFileSize,
} from "./file-kind.ts";

/** The API's limit for one issue file. */
export const maxAttachmentBytes = 10_000_000;
export const maxIssueEvidenceImageBytes = 10 * 1024 * 1024;
export const maxIssueEvidenceImages = 12;
export const issueEvidenceImageKinds = "PNG, JPEG, GIF or WebP";

/** The API's limit for a file name. */
const maxNameLength = 200;

const attachmentTypes: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  txt: "text/plain",
  text: "text/plain",
  md: "text/markdown",
  markdown: "text/markdown",
  pdf: PDF_TYPE,
  docx: DOCX_TYPE,
  xlsx: XLSX_TYPE,
  pptx: PPTX_TYPE,
};

/** The kinds of file an issue takes, for the drop zone's hint. */
export const attachmentKinds =
  "images, PDF, Word, Excel, PowerPoint, text and Markdown";

/** The type the API expects for a file name, or undefined when it takes none. */
export function attachmentType(name: string): string | undefined {
  const extension = fileExtension(name);

  return Object.hasOwn(attachmentTypes, extension)
    ? attachmentTypes[extension]
    : undefined;
}

/** A file the API takes, with the type to send it as (see `checkAttachment`). */
export interface CheckedFile {
  readonly file: File;
  readonly type: string;
}

/** A file the API takes, with the type to send it as, or why it refuses it. */
export type AttachmentCheck =
  | { readonly accepted: true; readonly type: string }
  | { readonly accepted: false; readonly refusal: string };

function refused(refusal: string): AttachmentCheck {
  return { accepted: false, refusal };
}

/** Whether the API takes a file, and with which type, before it is sent. */
export function checkAttachment(
  file: {
    readonly name: string;
    readonly size: number;
  },
  { imagesOnly = false }: { readonly imagesOnly?: boolean } = {},
): AttachmentCheck {
  const type = attachmentType(file.name);
  const maxBytes = imagesOnly ? maxIssueEvidenceImageBytes : maxAttachmentBytes;

  if (type === undefined || (imagesOnly && !type.startsWith("image/")))
    return refused(
      imagesOnly
        ? `Choose a ${issueEvidenceImageKinds} screenshot.`
        : `Issues take ${attachmentKinds} files (PNG, JPEG, GIF, WebP, PDF, DOCX, XLSX, PPTX, TXT, MD), not this type.`,
    );

  if (file.size > maxBytes)
    return refused(
      `This file is too big: ${imagesOnly ? "screenshots" : "issue files"} can be up to ${formatFileSize(maxBytes)}.`,
    );

  if (file.size === 0) return refused("This file is empty.");

  if (file.name.length > maxNameLength || file.name.trim() !== file.name)
    return refused(
      `Rename the file first: a name has at most ${maxNameLength} characters, with no space at either end.`,
    );

  return { accepted: true, type };
}

/**
 * A name for a pasted file. Browsers call a pasted screenshot "image.png";
 * it becomes "screenshot-2026-12-11-104500.png" (UTC) so several pastes
 * stay apart. A copied file keeps its own name.
 */
export function pastedFileName(name: string, now: Date): string {
  if (!/^image\.[a-z]+$/u.test(name)) return name;

  const stamp = now
    .toISOString()
    .slice(0, 19)
    .replace("T", "-")
    .replaceAll(":", "");

  return `screenshot-${stamp}.${fileExtension(name)}`;
}
