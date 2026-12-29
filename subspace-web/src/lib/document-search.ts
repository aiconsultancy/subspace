import { readBoolean, readString } from "./search-params.ts";

/** A revision and the optional catalogue view that opened the reader. */
export interface DocumentSearch {
  readonly revision?: number | string | undefined;
  readonly catalogueProject?: string | undefined;
  readonly catalogueInProject?: boolean | undefined;
  readonly catalogueTab?: "issue" | undefined;
  readonly catalogueQ?: string | undefined;
  readonly catalogueCursor?: string | undefined;
}

export function readDocumentSearch(
  search: Record<string, unknown>,
): DocumentSearch {
  const catalogue =
    search["from"] === "documents" && search["catalogueProject"] === undefined
      ? {
          catalogueProject: search["project"],
          catalogueQ: search["q"],
          catalogueCursor: search["cursor"],
        }
      : search;

  return {
    revision:
      typeof search["revision"] === "number"
        ? search["revision"]
        : readString(search["revision"]),
    catalogueProject: readString(catalogue["catalogueProject"]),
    catalogueInProject: readBoolean(search["catalogueInProject"]),
    catalogueTab: search["catalogueTab"] === "issue" ? "issue" : undefined,
    catalogueQ: readString(catalogue["catalogueQ"])?.slice(0, 200),
    catalogueCursor: readString(catalogue["catalogueCursor"]),
  };
}

/** Whether `/documents/<reference>` names a document by its ID, not a key. */
export function isDocumentId(reference: string) {
  return /^[\da-f-]{36}$/iu.test(reference);
}

export function revisionSearch(previous: DocumentSearch, revision?: number) {
  return {
    revision,
    catalogueProject: previous.catalogueProject,
    catalogueInProject: previous.catalogueInProject,
    catalogueTab: previous.catalogueTab,
    catalogueQ: previous.catalogueQ,
    catalogueCursor: previous.catalogueCursor,
  };
}
