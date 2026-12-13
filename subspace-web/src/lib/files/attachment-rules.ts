/**
 * What the API takes as an issue attachment, checked before a file is sent
 * so a person learns at once why one cannot be added. The API checks a
 * file's name against its type, so the type sent is the one its extension
 * names, whatever the browser guessed.
 */
import {
  DOCX_TYPE,
  MERMAID_TYPE,
  PDF_TYPE,
  PPTX_TYPE,
  XLSX_TYPE,
  fileExtension,
  formatFileSize,
} from "./file-kind.ts";

export const maxIssueEvidenceImages = 12;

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
  mmd: MERMAID_TYPE,
  mermaid: MERMAID_TYPE,
  pdf: PDF_TYPE,
  docx: DOCX_TYPE,
  xlsx: XLSX_TYPE,
  pptx: PPTX_TYPE,
};

const attachmentKinds =
  "images, PDF, Word, Excel, PowerPoint, text, Markdown and Mermaid";

const screenshotKinds = "PNG, JPEG, GIF or WebP";

export interface UploadPolicy {
  readonly types: Readonly<Record<string, string>>;
  readonly maxBytes: number;
  readonly kindsLabel: string;
  readonly noun: string;
  readonly typeRefusal: string;
  readonly compactSize?: boolean;
}

export const attachmentPolicy: UploadPolicy = {
  types: attachmentTypes,
  maxBytes: 10_000_000,
  kindsLabel: attachmentKinds,
  noun: "issue files",
  typeRefusal: `Issues take ${attachmentKinds} files (PNG, JPEG, GIF, WebP, PDF, DOCX, XLSX, PPTX, TXT, MD, MMD, MERMAID), not this type.`,
};

export const evidenceScreenshotPolicy: UploadPolicy = {
  types: Object.fromEntries(
    Object.entries(attachmentTypes).filter(([, type]) =>
      type.startsWith("image/"),
    ),
  ),
  maxBytes: 10 * 1024 * 1024,
  kindsLabel: screenshotKinds,
  noun: "screenshots",
  compactSize: true,
  typeRefusal: `Choose a ${screenshotKinds} screenshot.`,
};

/** The type the API expects for a file name, or undefined when it takes none. */
export function attachmentType(
  name: string,
  { types }: UploadPolicy = attachmentPolicy,
): string | undefined {
  const extension = fileExtension(name);

  return Object.hasOwn(types, extension) ? types[extension] : undefined;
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
  policy: UploadPolicy = attachmentPolicy,
): AttachmentCheck {
  const type = attachmentType(file.name, policy);
  const { maxBytes, noun, typeRefusal } = policy;

  if (type === undefined) return refused(typeRefusal);

  if (file.size > maxBytes)
    return refused(
      `This file is too big: ${noun} can be up to ${uploadSizeLabel(policy)}.`,
    );

  if (file.size === 0) return refused("This file is empty.");

  if (file.name.length > maxNameLength || file.name.trim() !== file.name)
    return refused(
      `Rename the file first: a name has at most ${maxNameLength} characters, with no space at either end.`,
    );

  return { accepted: true, type };
}

export function uploadSizeLabel({
  maxBytes,
  compactSize = false,
}: UploadPolicy) {
  return formatFileSize(maxBytes, { compact: compactSize });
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
