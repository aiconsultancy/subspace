import { UrlSearchBox } from "@/components/patterns/UrlSearchBox.tsx";
import { Button } from "@/components/ui/button.tsx";
import { IndentGlyph } from "@/pages/issues/components/IndentGlyph.tsx";
import { maxSearchLength } from "@/pages/issues/filters.ts";

import type { UrlSearchBoxHandle } from "@/components/patterns/UrlSearchBox.tsx";
import type { ReactNode, Ref } from "react";

export interface IssueToolbarProps {
  /** The tabs on the left. */
  readonly tabs: ReactNode;
  /** A control before the search, such as the project select. */
  readonly before?: ReactNode;
  readonly searchRef: Ref<UrlSearchBoxHandle>;
  readonly searchPlaceholder: string;
  readonly search: string;
  readonly onSearch: (text: string) => void;
  readonly filtersOpen: boolean;
  readonly onToggleFilters: () => void;
  /** Filters set (not the search), for the badge. */
  readonly filterCount: number;
  readonly subIssuesShown: boolean;
  readonly onToggleSubIssues: () => void;
}

/** Tabs on the left; search, Filters and the sub-issues toggle on the right. */
export function IssueToolbar({
  tabs,
  before,
  searchRef,
  searchPlaceholder,
  search,
  onSearch,
  filtersOpen,
  onToggleFilters,
  filterCount,
  subIssuesShown,
  onToggleSubIssues,
}: IssueToolbarProps) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
      {tabs}
      <div className="ml-auto flex flex-wrap items-center gap-2">
        {before}
        <UrlSearchBox
          ref={searchRef}
          label="Search issues"
          placeholder={searchPlaceholder}
          value={search}
          onSearch={onSearch}
          maxLength={maxSearchLength}
          className="w-[280px] max-w-full"
        />
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            aria-controls="issue-filters"
            aria-expanded={filtersOpen}
            onClick={onToggleFilters}
          >
            Filters
            {filterCount > 0 ? (
              <span className="inline-flex min-w-4.5 items-center justify-center rounded-full bg-primary px-1 text-[11px] leading-4.5 text-primary-foreground tabular-nums">
                {filterCount}
              </span>
            ) : null}
          </Button>
          <Button variant="outline" size="sm" onClick={onToggleSubIssues}>
            <IndentGlyph />
            {subIssuesShown ? "Hide sub-issues" : "Show sub-issues"}
          </Button>
        </div>
      </div>
    </div>
  );
}
