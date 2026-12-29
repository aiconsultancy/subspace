import { useNavigate, useSearch } from "@tanstack/react-router";

import { useListProject } from "@/pages/projects/use-list-project.ts";
import { useUrlSearchDraft } from "@/components/patterns/use-search-draft.ts";
import { useProjectEvidence } from "@/integrations/project-evidence/queries.ts";
import { useProjectSelection } from "@/integrations/projects/selection.ts";

import { defaultEvidenceFilters } from "./filters.ts";

import type { ProjectEvidenceFilters } from "@/integrations/project-evidence/types.ts";

/** Resolves the picker and URL filters, and keeps the selected project's read current. */
export function useProjectEvidencePage() {
  const { inProject, requested } = useListProject();

  const params = useSearch({
    from: inProject
      ? "/_shell/projects/$projectKey/evidence"
      : "/_shell/project-evidence/",
  });

  const navigate = useNavigate({
    from: inProject ? "/projects/$projectKey/evidence" : "/project-evidence/",
  });

  const directory = useProjectSelection(requested, inProject);
  const { selection } = directory;

  const filters = {
    state: params.state ?? defaultEvidenceFilters.state,
    groupBy: params.groupBy ?? defaultEvidenceFilters.groupBy,
    addedBy: params.addedBy ?? defaultEvidenceFilters.addedBy,
    q: params.q ?? defaultEvidenceFilters.q,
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

  const search = useUrlSearchDraft(filters.q, (q) => {
    handleFiltersChange({ q }, true);
  });

  return {
    inProject,
    directory,
    filters,
    issueReturn:
      inProject && projectKey
        ? {
            project: projectKey,
            fromEvidence: true as const,
            state: params.state,
            groupBy: params.groupBy,
            addedBy: params.addedBy,
            q: params.q,
          }
        : {},
    search,
    list,
    handleFiltersChange,
    handleClearFilters: () => {
      search.clear();
      handleFiltersChange({ state: "all", addedBy: "anyone", q: "" });
    },
    handleProjectChange: (next: string) => {
      void navigate({ search: (previous) => ({ ...previous, project: next }) });
    },
  };
}
