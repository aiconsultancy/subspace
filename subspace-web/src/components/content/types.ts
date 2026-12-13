/**
 * Shared props for content components: files shown as tiles and in the
 * viewer, and project documents shown in the viewer.
 */
import type { ReactNode } from "react";
import type { components } from "@/lib/api/generated/schema.d.ts";

/** A file attached to an issue, as the API returns it. */
export type Attachment = components["schemas"]["Attachment"];

/** A file shown as a tile and opened in the viewer. */
export interface FileItem {
  /** The API path the file is fetched from with the bearer token. */
  readonly url: string;
  readonly name: string;
  readonly contentType: string;
  readonly sizeBytes: number;
}

/** One file tile: the file, and anything shown under it, such as Remove. */
export interface FileTile {
  readonly file: FileItem;
  readonly action?: ReactNode | undefined;
}

/** The tile form of an issue attachment. */
export function attachmentFile(attachment: Attachment): FileItem {
  return {
    url: attachment.url,
    name: attachment.fileName,
    contentType: attachment.contentType,
    sizeBytes: attachment.sizeBytes,
  };
}

/** An evidence screenshot, fetched by the URL on its entry. */
export function evidenceScreenshotFile(
  image: components["schemas"]["IssueEvidenceImage"],
): FileItem {
  const { url, fileName, contentType, sizeBytes } = image;

  return { url, name: fileName, contentType, sizeBytes };
}

/** A project document shown as a tile and opened in the viewer. */
export interface DocumentItem {
  readonly projectKey: string;
  /** The document's id; the viewer reads its Markdown by it. */
  readonly id: string;
  readonly title: string;
  /** The document type's name, or null for none. */
  readonly typeName: string | null;
  /** The current revision number. */
  readonly revision: number;
}

/** One entry of the viewer's list. */
export type ViewerItem =
  | {
      readonly kind: "file";
      readonly url: string;
      readonly name: string;
      /** Null for a file only a link names, until it is fetched. */
      readonly contentType: string | null;
      /** Null when unknown until it is fetched. */
      readonly sizeBytes: number | null;
    }
  | ({ readonly kind: "document" } & DocumentItem);

/** A tile's file as a viewer entry. */
export function fileEntry(file: FileItem): ViewerItem {
  return {
    kind: "file",
    url: file.url,
    name: file.name,
    contentType: file.contentType,
    sizeBytes: file.sizeBytes,
  };
}

/** A project document as a viewer entry. */
export function documentEntry(document: DocumentItem): ViewerItem {
  return { kind: "document", ...document };
}

/** A document's caption: "<type> · Revision <n>", or "Revision <n>". */
export function documentCaption(
  document: Pick<DocumentItem, "typeName" | "revision">,
) {
  return document.typeName === null || document.typeName === ""
    ? `Revision ${document.revision}`
    : `${document.typeName} · Revision ${document.revision}`;
}
