import { readString } from "./search-params.ts";

/** A revision and the optional catalogue view that opened the reader. */
export interface DocumentSearch {
  readonly revision?: number | string | undefined;
  readonly catalogueProject?: string | undefined;
  readonly catalogueQ?: string | undefined;
  readonly catalogueCursor?: string | undefined;
}

export function readDocumentSearch(
  search: Record<string, unknown>,
): DocumentSearch {
  return {
    revision:
      typeof search["revision"] === "number"
        ? search["revision"]
        : readString(search["revision"]),
    catalogueProject: readString(search["catalogueProject"]),
    catalogueQ: readString(search["catalogueQ"])?.slice(0, 200),
    catalogueCursor: readString(search["catalogueCursor"]),
  };
}

export function revisionSearch(previous: DocumentSearch, revision?: number) {
  return {
    revision,
    catalogueProject: previous.catalogueProject,
    catalogueQ: previous.catalogueQ,
    catalogueCursor: previous.catalogueCursor,
  };
}
