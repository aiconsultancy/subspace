import { getRouteApi } from "@tanstack/react-router";

import { useProjectEvidence } from "@/integrations/project-evidence/queries.ts";
import { useProjectSelection } from "@/integrations/projects/selection.ts";

import { defaultEvidenceFilters } from "./filters.ts";

import type { ProjectEvidenceFilters } from "@/integrations/project-evidence/types.ts";

const route = getRouteApi("/_shell/project-evidence/");

/** Resolves the picker and URL filters, and keeps the selected project's read current. */
export function useProjectEvidencePage() {
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const directory = useProjectSelection(search.project);
  const { selection } = directory;

  const filters = {
    state: search.state ?? defaultEvidenceFilters.state,
    groupBy: search.groupBy ?? defaultEvidenceFilters.groupBy,
    addedBy: search.addedBy ?? defaultEvidenceFilters.addedBy,
    q: search.q ?? defaultEvidenceFilters.q,
  };

  const projectKey =
    selection.status === "selected" ? selection.project.key : null;

  const list = useProjectEvidence(projectKey, filters);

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
    directory,
    filters,
    list,
    handleFiltersChange,
    handleProjectChange: (next: string) => {
      void navigate({ search: (previous) => ({ ...previous, project: next }) });
    },
  };
}
