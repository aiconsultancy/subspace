import type { operations } from "@/lib/api/generated/schema.d.ts";

type Operation = operations["search.globalSearch"];

export type SearchQuery = Operation["parameters"]["query"];

type Results = Operation["responses"][200]["content"]["application/json"];

/** An API from before documents were searched sends no `documents` group. */
export type SearchResults = Omit<Results, "documents"> &
  Partial<Pick<Results, "documents">>;
