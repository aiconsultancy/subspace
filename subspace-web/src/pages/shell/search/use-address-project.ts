import { useParams, useSearch } from "@tanstack/react-router";

import { wholeRef } from "@/lib/refs/whole-ref.ts";
import { readString } from "@/lib/search-params.ts";

/**
 * The key of the project that the address names: by itself, in the key of an
 * issue, decision or document, or in `?project=`.
 */
export function useAddressProject() {
  const params = useParams({ strict: false });
  const search: Record<string, unknown> = useSearch({ strict: false });
  const key = params.issueKey ?? params.decisionId ?? params.reference ?? "";

  // Not every page's route reads `project`, so it may be of any type here.
  return (
    params.projectKey ??
    wholeRef(key)?.projectKey ??
    readString(search["project"])
  );
}
