import { useState } from "react";

import { noFilters } from "./query.ts";

import { useSubIssues } from "./use-sub-issues.ts";

import type { IssueFilters } from "./query.ts";

/** The New issue drawer is open, starting in this state if one is named. */
export interface NewIssueStart {
  readonly stateId?: string;
}

type AddressFilters = Pick<IssueFilters, "type" | "hasEvidence">;

/**
 * The applied filters, panel, sub-issues preference and New issue drawer.
 * Project Issues supplies the filters it takes from the address.
 */
export function useListControls(address?: {
  readonly filters: AddressFilters;
  readonly onChange: (filters: AddressFilters) => void;
}) {
  const [localFilters, setLocalFilters] = useState(noFilters);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [creating, setCreating] = useState<NewIssueStart | null>(null);
  const [subIssues, setSubIssues] = useSubIssues();

  const filters =
    address === undefined
      ? localFilters
      : { ...localFilters, ...address.filters };

  function handleFiltersChange(changes: Partial<IssueFilters>) {
    if (address === undefined) {
      setLocalFilters((previous) => ({ ...previous, ...changes }));

      return;
    }

    const { type, hasEvidence, ...local } = changes;

    const next = {
      type: type ?? filters.type,
      hasEvidence: "hasEvidence" in changes ? hasEvidence : filters.hasEvidence,
    };

    if (Object.keys(local).length > 0)
      setLocalFilters((previous) => ({ ...previous, ...local }));

    if (next.type !== filters.type || next.hasEvidence !== filters.hasEvidence)
      address.onChange(next);
  }

  return {
    filters,
    handleFiltersChange,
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
      setLocalFilters((previous) => ({ ...previous, q }));
    },
  };
}

export type ListControls = ReturnType<typeof useListControls>;
