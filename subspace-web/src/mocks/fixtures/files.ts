/**
 * Sample issue files for the mock API, served by `handlers/files.ts` at
 * the API's attachment and media paths. Each belongs to a project and is
 * served only to personas who can read it. Other areas show them through
 * `sampleAttachments` (issue attachments) and `sampleImages` (images in
 * Markdown).
 */
import {
  DOCX_TYPE,
  PDF_TYPE,
  PPTX_TYPE,
  SVG_TYPE,
  XLSX_TYPE,
} from "@/lib/files/file-kind.ts";

import {
  corruptDocx,
  sampleDocx,
  sampleLog,
  sampleMarkdown,
  samplePdf,
  sampleSvg,
  sampleText,
  sampleXlsx,
} from "./files-bytes.ts";
import { picture } from "./pictures.ts";
import { webFiles } from "./web/files.ts";

import type { Attachment } from "@/components/content/types.ts";
import type { PictureName } from "./pictures.ts";

export interface SampleFile {
  readonly id: string;
  /** The project whose issue holds the file. */
  readonly projectKey: string;
  /** `attachments` for attached files, `media` for images in Markdown. */
  readonly area: "attachments" | "media";
  readonly fileName: string;
  readonly contentType: string;
  /**
   * The size the attachment declares. It matches the bytes except for the
   * oversized file, which claims more so the viewer shows its too-big card;
   * the Word, Excel and picture sizes are checked against the bytes in tests.
   */
  readonly sizeBytes: number;
  readonly bytes: () => Uint8Array | Promise<Uint8Array>;
}

function fileId(sequence: number) {
  return `00000000-0000-4000-8000-00000000f1${String(sequence).padStart(2, "0")}`;
}

/** A file whose contents are made at once, so its size is theirs. */
function sample(
  sequence: number,
  fields: Omit<SampleFile, "id" | "sizeBytes" | "bytes"> & {
    readonly bytes: () => Uint8Array;
  },
): SampleFile {
  return { ...fields, id: fileId(sequence), sizeBytes: fields.bytes().length };
}

/** A file whose size is declared: a package, a picture, or one that claims another size. */
function declared(
  sequence: number,
  fields: Omit<SampleFile, "id">,
): SampleFile {
  return { ...fields, id: fileId(sequence) };
}

/** The sizes JSZip gives the sample packages (checked in `files.test.ts`). */
export const SAMPLE_DOCX_BYTES = 1434;
export const SAMPLE_XLSX_BYTES = 3202;

/** A file that shows one of the drawn screenshots. */
function pictured(
  sequence: number,
  fields: Pick<SampleFile, "projectKey" | "area" | "fileName">,
  name: PictureName,
) {
  return declared(sequence, { ...fields, ...picture(name) });
}

function sessionImage(
  sequence: number,
  name: "sessions-draft.png" | "sessions.png" | "session-detail.png",
) {
  return pictured(
    sequence,
    { projectKey: "PLAT", area: "media", fileName: name },
    name,
  );
}

/**
 * PLAT-12 has two versions of the session list and a session detail. Each shows
 * the page on the day its revision was saved: 28 November for revision 4 and
 * 30 November for revision 5.
 */
export const designScreenshots = [
  { revision: 4, image: sessionImage(14, "sessions-draft.png") },
  { revision: 5, image: sessionImage(15, "sessions.png") },
  { revision: 5, image: sessionImage(16, "session-detail.png") },
];

export const designImages = designScreenshots.map(({ image }) => image);

/** The pictures of an issue's design documents, by issue key. */
export const documentImages: Readonly<Record<string, readonly SampleFile[]>> = {
  "PLAT-12": designImages,
  "WEB-3": webFiles,
};

const inDocuments = new Set(Object.values(documentImages).flat());

/** The pictures of a project that are not in a design document. */
export function looseImages(projectKey: string | undefined) {
  return sampleFiles.filter(
    (file) =>
      file.area === "media" &&
      file.projectKey === projectKey &&
      !inDocuments.has(file),
  );
}

export const sampleFiles: readonly SampleFile[] = [
  ...designImages,
  pictured(
    1,
    {
      projectKey: "PLAT",
      area: "attachments",
      fileName: "dashboard-mock-up.png",
    },
    "overview.png",
  ),
  sample(2, {
    projectKey: "PLAT",
    area: "attachments",
    fileName: "request-flow.svg",
    contentType: SVG_TYPE,
    bytes: sampleSvg,
  }),
  sample(3, {
    projectKey: "PLAT",
    area: "attachments",
    fileName: "service-review.pdf",
    contentType: PDF_TYPE,
    bytes: samplePdf,
  }),
  sample(4, {
    projectKey: "PLAT",
    area: "attachments",
    fileName: "deployment-notes.txt",
    contentType: "text/plain",
    bytes: sampleText,
  }),
  sample(5, {
    projectKey: "PLAT",
    area: "attachments",
    fileName: "release-plan.md",
    contentType: "text/markdown",
    bytes: sampleMarkdown,
  }),
  declared(6, {
    projectKey: "PLAT",
    area: "attachments",
    fileName: "project-brief.docx",
    contentType: DOCX_TYPE,
    sizeBytes: SAMPLE_DOCX_BYTES,
    bytes: sampleDocx,
  }),
  declared(7, {
    projectKey: "PLAT",
    area: "attachments",
    fileName: "budget.xlsx",
    contentType: XLSX_TYPE,
    sizeBytes: SAMPLE_XLSX_BYTES,
    bytes: sampleXlsx,
  }),
  sample(8, {
    projectKey: "PLAT",
    area: "attachments",
    fileName: "build.log",
    contentType: "text/plain",
    bytes: sampleLog,
  }),
  declared(9, {
    projectKey: "PLAT",
    area: "attachments",
    fileName: "full-export.xlsx",
    contentType: XLSX_TYPE,
    sizeBytes: 16 * 1024 * 1024,
    bytes: sampleXlsx,
  }),
  sample(10, {
    projectKey: "PLAT",
    area: "attachments",
    fileName: "interrupted-upload.docx",
    contentType: DOCX_TYPE,
    bytes: corruptDocx,
  }),
  declared(11, {
    projectKey: "PLAT",
    area: "attachments",
    fileName: "kick-off.pptx",
    contentType: PPTX_TYPE,
    sizeBytes: 48_213,
    bytes: corruptDocx,
  }),
  pictured(
    12,
    {
      projectKey: "PLAT",
      area: "media",
      fileName: "screenshot.png",
    },
    "board-after.png",
  ),
  pictured(
    13,
    {
      projectKey: "MOB",
      area: "attachments",
      fileName: "store-listing.png",
    },
    "store-listing.png",
  ),
  ...webFiles,
];

export function sampleFileUrl(file: SampleFile) {
  return `/api/v1/issues/${file.area}/${file.id}`;
}

/** A sample file as an issue attachment, as the API lists them. */
export function sampleAttachment(file: SampleFile): Attachment {
  return {
    mediaId: file.id,
    version: 1,
    kind: file.contentType.startsWith("image/") ? "image" : "file",
    fileName: file.fileName,
    contentType: file.contentType,
    sizeBytes: file.sizeBytes,
    // Not a real digest: the mock never checks it.
    sha256: file.id.replaceAll("-", "").padEnd(64, "0"),
    url: sampleFileUrl(file),
    expiresAt: null,
    publicFileId: file.id,
    removal: "available",
  };
}

/** The attachments of a project's sample files, for issue fixtures. */
export function sampleAttachments(projectKey = "PLAT"): Attachment[] {
  return sampleFiles.flatMap((file) =>
    file.projectKey === projectKey && file.area === "attachments"
      ? [sampleAttachment(file)]
      : [],
  );
}

/** Markdown image lines for a project's sample images, for issue and comment bodies. */
export function sampleImages(projectKey = "PLAT"): string[] {
  return looseImages(projectKey).map(
    (file) => `![${file.fileName}](${sampleFileUrl(file)})`,
  );
}
