import { useState } from "react";

import { noFilters } from "@/integrations/issues/query.ts";

import { useSubIssues } from "./use-sub-issues.ts";

/**
 * A list page's own state: search and filters (not in the URL), the Filters
 * panel, the sub-issues preference and the New issue drawer.
 */
export function useListControls() {
  const [filters, setFilters] = useState(noFilters);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [subIssues, setSubIssues] = useSubIssues();

  return {
    filters,
    handleFiltersChange: setFilters,
    filtersOpen,
    handleToggleFilters: () => {
      setFiltersOpen((open) => !open);
    },
    subIssues,
    setSubIssues,
    creating,
    handleCreatingChange: setCreating,
    handleSearch: (q: string) => {
      setFilters((previous) => ({ ...previous, q }));
    },
  };
}

export type ListControls = ReturnType<typeof useListControls>;
