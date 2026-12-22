import { useCallback, useState } from "react";

import {
  useSearchDraft,
  useUrlSearchDraft,
} from "@/components/patterns/use-search-draft.ts";

import { useSubIssues } from "./use-sub-issues.ts";

import type { IssueFilters } from "./filters.ts";

/** Search for My issues, whose filters stay local to the page. */
export function useIssueSearch(
  q: string | undefined,
  changeFilters: (patch: IssueFilters) => void,
) {
  return useSearchDraft(q ?? "", (text) => {
    changeFilters({ q: text || undefined });
  });
}

/** Search the project issue list and keep the term in the address. */
export function useUrlIssueSearch(
  q: string | undefined,
  changeFilters: (patch: IssueFilters) => void,
) {
  return useUrlSearchDraft(q ?? "", (text) => {
    changeFilters({ q: text || undefined });
  });
}

/** The New issue drawer is open, starting in this state if one is named. */
export interface NewIssueStart {
  readonly stateId?: string;
}

/** The filter panel, sub-issues preference and New issue drawer. */
export function useListControls() {
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [creating, setCreating] = useState<NewIssueStart | null>(null);
  const [subIssues, updateSubIssues] = useSubIssues();

  const [trackerExpansion, setTrackerExpansion] = useState<
    ReadonlyMap<string, boolean>
  >(() => new Map());

  const setSubIssues = useCallback(
    (shown: boolean) => {
      updateSubIssues(shown);
      setTrackerExpansion(new Map());
    },
    [updateSubIssues],
  );

  const handleToggleTracker = useCallback((id: string, shown: boolean) => {
    setTrackerExpansion((current) => new Map(current).set(id, shown));
  }, []);

  return {
    filtersOpen,
    handleToggleFilters: () => {
      setFiltersOpen((open) => !open);
    },
    subIssues,
    setSubIssues,
    trackerExpansion,
    handleToggleTracker,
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
