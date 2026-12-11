import { useMemo } from "react";

import { EntryTiles } from "./EntryTiles.tsx";
import { documentEntry } from "./types.ts";

import type { DocumentItem } from "./types.ts";

export interface DocumentTilesProps {
  readonly documents: readonly DocumentItem[];
  /** The accessible name of the list, for example "Documents". */
  readonly label: string;
}

/**
 * Project document tiles; activating one opens it in the viewer, with its
 * Markdown and "Open page", and the other documents a key away.
 */
export function DocumentTiles({ documents, label }: DocumentTilesProps) {
  const tiles = useMemo(
    () => documents.map((document) => ({ item: documentEntry(document) })),
    [documents],
  );

  return <EntryTiles tiles={tiles} label={label} compact={false} />;
}
