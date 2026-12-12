import { getRouteApi } from "@tanstack/react-router";

import { useServices } from "@/app/services-context.ts";
import { useLiveRefresh } from "@/integrations/live/hooks.ts";
import { projectEvidenceKeys } from "@/integrations/project-evidence/keys.ts";
import { useProjectEvidence } from "@/integrations/project-evidence/queries.ts";
import { useProjectEvidenceSupport } from "@/integrations/project-evidence/support.ts";
import { useProjectDirectory } from "@/integrations/projects/directory.ts";
import {
  chooseProject,
  rememberProject,
} from "@/pages/issues/project-choice.ts";

import { defaultEvidenceFilters } from "./filters.ts";

import type { ProjectEvidenceFilters } from "@/integrations/project-evidence/types.ts";

const route = getRouteApi("/_shell/project-evidence/");

/** Resolves the picker and URL filters, and keeps the selected project's read current. */
export function useProjectEvidencePage() {
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const support = useProjectEvidenceSupport();
  const directory = useProjectDirectory();
  const { queryClient } = useServices();
  const projects = (directory.data ?? []).filter(({ archived }) => !archived);
  const { key, project } = chooseProject(search.project, projects);

  const filters = {
    state: search.state ?? defaultEvidenceFilters.state,
    groupBy: search.groupBy ?? defaultEvidenceFilters.groupBy,
    addedBy: search.addedBy ?? defaultEvidenceFilters.addedBy,
    q: search.q ?? defaultEvidenceFilters.q,
  };

  const projectKey = support === "available" ? (project?.key ?? null) : null;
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
    projects,
    key,
    projectKey,
    filters,
    list,
    handleFiltersChange,
    handleProjectChange: (next: string) => {
      rememberProject(next);
      void navigate({ search: (previous) => ({ ...previous, project: next }) });
    },
  };
}
