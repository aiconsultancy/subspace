import { useState } from "react";

import { noFilters } from "./query.ts";

import { useSubIssues } from "./use-sub-issues.ts";

import type { IssueFilters } from "./query.ts";

/** The New issue drawer is open, starting in this state if one is named. */
export interface NewIssueStart {
  readonly stateId?: string;
}

/**
 * A list page's own state: search and filters (not in the URL), the Filters
 * panel, the sub-issues preference and the New issue drawer.
 */
export function useListControls() {
  const [filters, setFilters] = useState(noFilters);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [creating, setCreating] = useState<NewIssueStart | null>(null);
  const [subIssues, setSubIssues] = useSubIssues();

  return {
    filters,
    handleFiltersChange: (next: IssueFilters) => {
      setFilters(next);
    },
    filtersOpen,
    handleToggleFilters: () => {
      setFiltersOpen((open) => !open);
    },
    subIssues,
    setSubIssues,
    /** The open New issue drawer's start, or null when it is closed. */
    creating,
    /** Opens New issue in the project's default state, or closes it. */
    handleCreatingChange: (open: boolean) => {
      setCreating(open ? {} : null);
    },
    /** Opens New issue in a state, from a board column. */
    handleCreateIn: (stateId: string) => {
      setCreating({ stateId });
    },
    handleSearch: (q: string) => {
      setFilters((previous) => ({ ...previous, q }));
    },
  };
}

export type ListControls = ReturnType<typeof useListControls>;
