/** What the route reads from the URL, apart from the filters' texts. */
import { readString } from "@/lib/search-params.ts";

import type { ProjectEvidenceFilters } from "@/integrations/project-evidence/types.ts";

const states = ["all", "completed", "open"] as const;
const groupings = ["tracker", "milestone", "none"] as const;
const authors = ["anyone", "people", "agents"] as const;

export interface ProjectEvidenceSearch {
  readonly project?: string | undefined;
  readonly state?: ProjectEvidenceFilters["state"] | undefined;
  readonly groupBy?: ProjectEvidenceFilters["groupBy"] | undefined;
  readonly addedBy?: ProjectEvidenceFilters["addedBy"] | undefined;
  readonly q?: string | undefined;
}

export function readProjectEvidenceSearch(
  search: Record<string, unknown>,
): ProjectEvidenceSearch {
  return {
    project: readString(search["project"]),
    state: states.find((id) => id === search["state"]),
    groupBy: groupings.find((id) => id === search["groupBy"]),
    addedBy: authors.find((id) => id === search["addedBy"]),
    q: readString(search["q"])?.slice(0, 200),
  };
}
