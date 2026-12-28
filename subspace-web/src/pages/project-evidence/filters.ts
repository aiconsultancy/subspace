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
