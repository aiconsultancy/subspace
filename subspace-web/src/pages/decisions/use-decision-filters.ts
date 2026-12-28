import { getRouteApi } from "@tanstack/react-router";

import { useUrlSearchDraft } from "@/components/patterns/use-search-draft.ts";

import { readFilters, searchFor } from "./filters.ts";

import type { DecisionFilters } from "@/integrations/decisions/types.ts";

const route = getRouteApi("/_shell/decisions/");

/** The applied address filters and the search text still being edited. */
export function useDecisionFilters() {
  const filters = readFilters(route.useSearch());
  const navigate = route.useNavigate();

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

  return {
    filters,
    search,
    change,
    handleStatusChange: (status: DecisionFilters["status"]) => {
      change({ status }, { replace: false });
    },
    /** Shows only the proposed decisions assigned to the person, or every one again. */
    handleToggleWaiting: () => {
      search.clear();
      void navigate({
        search: filters.assignedToMe ? {} : { assignedToMe: true },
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
