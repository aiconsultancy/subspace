import { getRouteApi } from "@tanstack/react-router";

import { useServices } from "@/app/services-context.ts";
import { useLiveRefresh } from "@/integrations/live/hooks.ts";
import { projectEvidenceKeys } from "@/integrations/project-evidence/keys.ts";
import { useProjectEvidence } from "@/integrations/project-evidence/queries.ts";
import { useProjectEvidenceSupport } from "@/integrations/project-evidence/support.ts";
import { useProjectSelection } from "@/integrations/projects/selection.ts";

import { defaultEvidenceFilters } from "./filters.ts";

import type { ProjectEvidenceFilters } from "@/integrations/project-evidence/types.ts";

const route = getRouteApi("/_shell/project-evidence/");

/** Resolves the picker and URL filters, and keeps the selected project's read current. */
export function useProjectEvidencePage() {
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const support = useProjectEvidenceSupport();
  const directory = useProjectSelection(search.project);
  const { selection } = directory;
  const { queryClient } = useServices();

  const filters = {
    state: search.state ?? defaultEvidenceFilters.state,
    groupBy: search.groupBy ?? defaultEvidenceFilters.groupBy,
    addedBy: search.addedBy ?? defaultEvidenceFilters.addedBy,
    q: search.q ?? defaultEvidenceFilters.q,
  };

  const projectKey =
    support === "available" && selection.status === "selected"
      ? selection.project.key
      : null;

  const list = useProjectEvidence(projectKey, filters);

  // The shared access reset clears all reads under the per-project key.
  useLiveRefresh(projectKey === null ? [] : [projectKey], () => {
    if (projectKey !== null)
      void queryClient.invalidateQueries({
        queryKey: projectEvidenceKeys.project(projectKey),
      });
  });

  function handleFiltersChange(
    next: Partial<ProjectEvidenceFilters>,
    replace = false,
  ) {
    void navigate({
      replace,
      search: (previous) => {
        const updated = { ...previous, ...next };

        if (updated.q === "") updated.q = undefined;

        return updated;
      },
    });
  }

  return {
    support,
    directory,
    filters,
    list,
    handleFiltersChange,
    handleProjectChange: (next: string) => {
      void navigate({ search: (previous) => ({ ...previous, project: next }) });
    },
  };
}
