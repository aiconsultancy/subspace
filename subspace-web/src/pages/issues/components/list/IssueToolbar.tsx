import { FiltersButton } from "@/components/patterns/FiltersButton.tsx";
import { UrlSearchBox } from "@/components/patterns/UrlSearchBox.tsx";
import { Button } from "@/components/ui/button.tsx";
import { IndentGlyph } from "@/pages/issues/components/IndentGlyph.tsx";
import { maxSearchLength } from "@/pages/issues/filters.ts";

import type { SearchDraft } from "@/components/patterns/use-search-draft.ts";
import type { ReactNode } from "react";

export interface IssueToolbarProps {
  /** The tabs on the left. */
  readonly tabs: ReactNode;
  /** A control before the search, such as the project select. */
  readonly before?: ReactNode;
  readonly searchPlaceholder: string;
  readonly searchLabel: string;
  readonly search: SearchDraft;
  readonly filtersOpen: boolean;
  readonly onToggleFilters: () => void;
  readonly onClearFilters: () => void;
  /** Filters set (not the search), for the badge. */
  readonly filterCount: number;
  readonly subIssuesShown: boolean;
  readonly onToggleSubIssues?: (() => void) | undefined;
}

/** Tabs on the left; search, Filters and the sub-issues toggle on the right. */
export function IssueToolbar({
  tabs,
  before,
  searchPlaceholder,
  searchLabel,
  search,
  filtersOpen,
  onToggleFilters,
  onClearFilters,
  filterCount,
  subIssuesShown,
  onToggleSubIssues,
}: IssueToolbarProps) {
  return (
    <div className="@container flex flex-wrap items-center gap-x-4 gap-y-2">
      {tabs}
      <div className="ml-auto flex max-w-full flex-wrap items-center gap-2">
        {before}
        <UrlSearchBox
          label={searchLabel}
          placeholder={searchPlaceholder}
          search={search}
          maxLength={maxSearchLength}
          className="w-[280px] max-w-full"
        />
        <div className="flex flex-wrap items-center gap-2">
          <FiltersButton
            controls="issue-filters"
            open={filtersOpen}
            onToggle={onToggleFilters}
            count={filterCount}
            onClear={filtersOpen ? undefined : onClearFilters}
          />
          {onToggleSubIssues ? (
            <Button variant="outline" size="sm" onClick={onToggleSubIssues}>
              <IndentGlyph />
              {subIssuesShown ? "Hide sub-issues" : "Show sub-issues"}
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
