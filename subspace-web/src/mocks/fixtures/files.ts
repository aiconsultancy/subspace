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
  pngBytes,
  sampleDocx,
  sampleLog,
  sampleMarkdown,
  samplePdf,
  samplePng,
  sampleSvg,
  sampleText,
  sampleXlsx,
} from "./files-bytes.ts";

import type { Attachment } from "@/components/content/types.ts";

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
   * the Word and Excel sizes are checked against the built bytes in tests.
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

/** A file whose size is declared: a package, or one that claims another size. */
function declared(
  sequence: number,
  fields: Omit<SampleFile, "id">,
): SampleFile {
  return { ...fields, id: fileId(sequence) };
}

/** The sizes JSZip gives the sample packages (checked in `files.test.ts`). */
export const SAMPLE_DOCX_BYTES = 1434;
export const SAMPLE_XLSX_BYTES = 3202;

function sessionImage(
  sequence: number,
  fileName: string,
  view: "draft" | "list" | "detail",
) {
  return sample(sequence, {
    projectKey: "PLAT",
    area: "media",
    fileName,
    contentType: "image/png",
    bytes: () =>
      pngBytes(320, 200, (x, y) => {
        if (y < 25 || (x < 48 && view !== "draft")) return [41, 58, 87];

        if (x < 60 || x > 307 || y < 36 || y > 183) return [236, 241, 249];

        if (y < 44 && x < 166) return [55, 91, 142];

        if (y < 56 || (view !== "detail" && y % 32 < 5)) return [236, 241, 249];

        if (x > 248 && x < 297 && y % 32 > 12 && y % 32 < 24)
          return [53, 139, 145];

        if (
          x > 73 &&
          x < (view === "detail" ? 221 : 162) &&
          y % 32 > 16 &&
          y % 32 < 21
        )
          return [139, 157, 184];

        return [255, 255, 255];
      }),
  });
}

/** PLAT-12 has two versions of the session list and a session detail. */
export const designScreenshots = [
  { revision: 4, image: sessionImage(14, "sessions-draft.png", "draft") },
  { revision: 5, image: sessionImage(15, "sessions.png", "list") },
  { revision: 5, image: sessionImage(16, "session-detail.png", "detail") },
];

export const designImages = designScreenshots.map(({ image }) => image);

export const sampleFiles: readonly SampleFile[] = [
  ...designImages,
  sample(1, {
    projectKey: "PLAT",
    area: "attachments",
    fileName: "dashboard-mock-up.png",
    contentType: "image/png",
    bytes: samplePng,
  }),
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
  sample(12, {
    projectKey: "PLAT",
    area: "media",
    fileName: "screenshot.png",
    contentType: "image/png",
    bytes: samplePng,
  }),
  sample(13, {
    projectKey: "MOB",
    area: "attachments",
    fileName: "store-listing.png",
    contentType: "image/png",
    bytes: samplePng,
  }),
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
  return sampleFiles.flatMap((file) =>
    file.projectKey === projectKey &&
    file.area === "media" &&
    !designImages.includes(file)
      ? [`![${file.fileName}](${sampleFileUrl(file)})`]
      : [],
  );
}
