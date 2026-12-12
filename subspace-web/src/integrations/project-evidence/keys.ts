import { queryOptions, skipToken } from "@tanstack/react-query";

import { projectKeys } from "@/integrations/projects/keys.ts";

import type { ProjectEvidenceFilters } from "./types.ts";

export const projectEvidenceKeys = {
  project: (key: string) => [...projectKeys.project(key), "evidence"] as const,
  filters: (key: string, filters: ProjectEvidenceFilters) =>
    [...projectEvidenceKeys.project(key), filters] as const,
  list: (key: string, filters: ProjectEvidenceFilters, generation: number) =>
    [...projectEvidenceKeys.filters(key, filters), generation] as const,
};

/** Keep the generation for as long as any of this project's pages can be cached. */
export function projectEvidenceGeneration(project: string) {
  return queryOptions({
    queryKey: ["project-evidence-generation", project.toUpperCase()] as const,
    queryFn: skipToken,
    initialData: 0,
    gcTime: Infinity,
  });
}
