import { cleanFileName } from "@/lib/files/download-name.ts";
import { fileSummary } from "@/lib/files/file-kind.ts";

import { documentCaption } from "./types.ts";

import type { ViewerItem } from "./types.ts";
import type { FilePreview } from "./use-file-preview.ts";

/** A stable key for an entry: its file's URL or its document's id. */
export function entryKey(item: ViewerItem) {
  return item.kind === "file" ? item.url : `${item.projectKey}/${item.id}`;
}

/** What an entry is called: the file's cleaned name (the served one once fetched) or the document's title. */
export function entryTitle(item: ViewerItem, preview?: FilePreview) {
  if (item.kind === "document") return item.title;

  return preview?.name ?? cleanFileName(item.name);
}

/** The line under the title: "PNG image · 80 KB", or a document's caption. */
export function entrySummary(item: ViewerItem, preview?: FilePreview) {
  if (item.kind === "document") return documentCaption(item);

  return fileSummary(
    item.contentType ?? preview?.contentType ?? null,
    entryTitle(item, preview),
    item.sizeBytes ?? preview?.sizeBytes ?? null,
  );
}
