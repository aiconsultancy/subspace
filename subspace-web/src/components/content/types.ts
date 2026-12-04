/**
 * Shared props for content components. The reference-tile and file-viewer work replaces the
 * placeholder components in this folder; the props here are the contract the pages build on.
 */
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

/** The tile form of an issue attachment. */
export function attachmentFile(attachment: Attachment): FileItem {
  return {
    url: attachment.url,
    name: attachment.fileName,
    contentType: attachment.contentType,
    sizeBytes: attachment.sizeBytes,
  };
}
