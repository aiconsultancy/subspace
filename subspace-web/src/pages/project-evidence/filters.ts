import { readString } from "@/lib/search-params.ts";

import type { ProjectEvidenceFilters } from "@/integrations/project-evidence/types.ts";

export const evidenceStates = [
  { id: "all", label: "All" },
  { id: "completed", label: "Done" },
  { id: "open", label: "Open" },
] as const;

export const evidenceGroupings = [
  { id: "tracker", label: "Group by tracker" },
  { id: "milestone", label: "Group by milestone" },
  { id: "none", label: "Newest first" },
] as const;

export const evidenceAuthors = [
  { id: "anyone", label: "Added by anyone" },
  { id: "people", label: "Added by people" },
  { id: "agents", label: "Added by agents" },
] as const;

export const defaultEvidenceFilters: ProjectEvidenceFilters = {
  state: "all",
  groupBy: "tracker",
  addedBy: "anyone",
  q: "",
};

interface ProjectEvidenceSearch {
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
    state: evidenceStates.find(({ id }) => id === search["state"])?.id,
    groupBy: evidenceGroupings.find(({ id }) => id === search["groupBy"])?.id,
    addedBy: evidenceAuthors.find(({ id }) => id === search["addedBy"])?.id,
    q: readString(search["q"])?.slice(0, 200),
  };
}
