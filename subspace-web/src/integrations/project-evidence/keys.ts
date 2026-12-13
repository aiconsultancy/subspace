import { projectKeys } from "@/integrations/projects/keys.ts";

import type { ProjectEvidenceFilters } from "./types.ts";

export const projectEvidenceKeys = {
  project: (key: string) => [...projectKeys.project(key), "evidence"] as const,
  list: (key: string, filters: ProjectEvidenceFilters) =>
    [...projectEvidenceKeys.project(key), filters] as const,
};
