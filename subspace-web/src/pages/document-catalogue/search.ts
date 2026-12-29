import { readString } from "@/lib/search-params.ts";

interface CatalogueSearch {
  readonly project?: string | undefined;
  readonly tab?: "issue" | undefined;
  readonly q?: string | undefined;
  readonly cursor?: string | undefined;
}

export function readCatalogueSearch({
  project,
  tab,
  scope,
  q,
  cursor,
}: Record<string, unknown>): CatalogueSearch {
  return {
    project: readString(project),
    tab: (tab ?? scope) === "issue" ? "issue" : undefined,
    q: readString(q)?.slice(0, 200),
    cursor: readString(cursor),
  };
}
