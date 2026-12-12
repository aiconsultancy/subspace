import { useState } from "react";

import { useSubIssues } from "./use-sub-issues.ts";

/** The New issue drawer is open, starting in this state if one is named. */
export interface NewIssueStart {
  readonly stateId?: string;
}

/** The filter panel, sub-issues preference and New issue drawer. */
export function useListControls() {
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [creating, setCreating] = useState<NewIssueStart | null>(null);
  const [subIssues, setSubIssues] = useSubIssues();

  return {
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
  };
}

export type ListControls = ReturnType<typeof useListControls>;
