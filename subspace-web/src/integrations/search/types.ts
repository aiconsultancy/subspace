import type { operations } from "@/lib/api/generated/schema.d.ts";

type Operation = operations["search.globalSearch"];

export type SearchQuery = Operation["parameters"]["query"];

export type SearchResults =
  Operation["responses"][200]["content"]["application/json"];
