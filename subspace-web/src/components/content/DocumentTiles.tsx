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
  const items = useMemo(
    () => documents.map((document) => documentEntry(document)),
    [documents],
  );

  return <EntryTiles items={items} label={label} compact={false} />;
}
