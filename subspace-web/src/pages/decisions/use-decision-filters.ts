import { linkOptions, useNavigate, useSearch } from "@tanstack/react-router";

import { useListProject } from "@/pages/projects/use-list-project.ts";
import { useRecordListReturn } from "@/components/patterns/use-list-return.ts";
import { useUrlSearchDraft } from "@/components/patterns/use-search-draft.ts";

import { defaultStatus, readFilters, searchFor } from "./filters.ts";

import type { DecisionFilters } from "@/integrations/decisions/types.ts";

/** The applied address filters and the search text still being edited. */
export function useDecisionFilters() {
  const { inProject, requested } = useListProject();

  const params = useSearch({
    from: inProject
      ? "/_shell/projects/$projectKey/decisions"
      : "/_shell/decisions/",
  });

  const navigate = useNavigate({
    from: inProject ? "/projects/$projectKey/decisions" : "/decisions/",
  });

  const filters = readFilters({
    ...params,
    project: requested,
  });

  const { project, ...applied } = searchFor(filters);
  useRecordListReturn("/_shell/decisions/$decisionId", {
    label: "Decisions",
    ...(inProject && project
      ? linkOptions({
          to: "/projects/$projectKey/decisions",
          params: { projectKey: project },
          search: applied,
        })
      : linkOptions({ to: "/decisions", search: { project, ...applied } })),
  });

  function change(
    next: Partial<DecisionFilters>,
    { replace }: { readonly replace: boolean },
  ) {
    void navigate({
      search: (previous) => searchFor({ ...readFilters(previous), ...next }),
      replace,
    });
  }

  const search = useUrlSearchDraft(filters.q, (q) => {
    change({ q }, { replace: true });
  });

  // On one project's page nothing asks.
  const onlyWaiting =
    filters.assignedToMe &&
    filters.status === defaultStatus &&
    filters.maker === null &&
    filters.q === "";

  return {
    inProject,
    filters,
    /** The list is exactly the proposed decisions assigned to the person. */
    onlyWaiting,
    search,
    change,
    handleStatusChange: (status: DecisionFilters["status"]) => {
      change({ status }, { replace: false });
    },
    /** Shows only the proposed decisions assigned to the person, or every one again. */
    handleToggleWaiting: () => {
      search.clear();
      void navigate({
        search: onlyWaiting ? {} : { assignedToMe: true },
      });
    },
    /** Keeps the project: with one chosen, this is that project's page. */
    handleClearFilters: () => {
      search.clear();
      change(
        { maker: null, assignedToMe: false, assigneeId: null, q: "" },
        { replace: false },
      );
    },
  };
}
