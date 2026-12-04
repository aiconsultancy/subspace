import { fileBadge, fileCategory, isImageType } from "@/lib/files/file-kind.ts";

import type { ViewerItem } from "./types.ts";
import type { FileCategory } from "@/lib/files/file-kind.ts";

/**
 * A thumbnail's type colour and badge. The colours are the theme's tones,
 * so each type keeps its colour in both themes.
 */

const TONES: Readonly<Record<FileCategory, string>> = {
  image: "text-tone-cyan bg-tone-cyan/9",
  pdf: "text-tone-red bg-tone-red/9",
  markdown: "text-muted-foreground bg-muted-foreground/9",
  text: "text-muted-foreground bg-muted-foreground/9",
  word: "text-tone-blue bg-tone-blue/9",
  spreadsheet: "text-tone-green bg-tone-green/9",
  slides: "text-tone-orange bg-tone-orange/9",
  other: "text-muted-foreground bg-muted-foreground/6",
  document: "text-primary bg-primary/9",
};

/** The category a viewer entry shows as. */
export function entryCategory(item: ViewerItem): FileCategory {
  return item.kind === "document"
    ? "document"
    : fileCategory(item.contentType, item.name);
}

export function toneClasses(category: FileCategory) {
  return TONES[category];
}

/** The badge: the extension in capitals, or the document type's name ("Doc" without one). */
export function entryBadge(item: ViewerItem) {
  if (item.kind === "document")
    return item.typeName === null || item.typeName === ""
      ? "Doc"
      : item.typeName;

  return fileBadge(item.name, item.contentType);
}

/** True when the entry is an image the API typed as one. */
export function isImageEntry(item: ViewerItem) {
  return item.kind === "file" && isImageType(item.contentType);
}
