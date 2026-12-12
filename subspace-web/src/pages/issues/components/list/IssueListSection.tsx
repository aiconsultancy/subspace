import { useLabels } from "@/integrations/issues/queries.ts";
import { activeFilterCount } from "@/pages/issues/query.ts";

import { FiltersPanel } from "./FiltersPanel.tsx";
import { IssueList } from "./IssueList.tsx";
import { IssueToolbar } from "./IssueToolbar.tsx";
import { useOwnerFilterOptions } from "./use-owner-filter-options.ts";

import type { ReactNode } from "react";
import type { FilterFields, IssueFilters } from "@/pages/issues/query.ts";
import type { ListControls } from "@/pages/issues/use-list-controls.ts";
import type { useIssueListView } from "@/pages/issues/use-issue-list.ts";

export interface IssueListSectionProps {
  readonly controls: ListControls;
  readonly list: ReturnType<typeof useIssueListView>;
  readonly tabs: ReactNode;
  /** A control before the search (the project select). */
  readonly before?: ReactNode;
  readonly searchPlaceholder: string;
  /** The people filters the list offers (My issues' tabs already say who). */
  readonly fields: FilterFields;
  /** The filters as the list applies them (`applicableFilters`). */
  readonly applied: IssueFilters;
  readonly filtered: boolean;
  /** The projects whose people the Owner filter offers. */
  readonly ownerProjects: readonly string[];
  /** Replaces the list (no projects, project not found). */
  readonly instead?: ReactNode;
  /** What failed, for the problem state. */
  readonly what: string;
  readonly loadingLabel: string;
  readonly skeletonRows: number;
  readonly emptyText: string;
  readonly onRetry: () => void;
}

/** The toolbar, the Filters panel and the list, as both list pages lay them out. */
export function IssueListSection({
  controls,
  list,
  tabs,
  before,
  searchPlaceholder,
  fields,
  applied,
  filtered,
  ownerProjects,
  instead,
  what,
  loadingLabel,
  skeletonRows,
  emptyText,
  onRetry,
}: IssueListSectionProps) {
  const labels = useLabels(controls.filtersOpen);

  const owners = useOwnerFilterOptions(
    ownerProjects,
    controls.filtersOpen && fields.owner,
    controls.filters.owner,
  );

  const activeCount = activeFilterCount(applied);

  return (
    <>
      <IssueToolbar
        tabs={tabs}
        before={before}
        searchPlaceholder={searchPlaceholder}
        onSearch={controls.handleSearch}
        filtersOpen={controls.filtersOpen}
        onToggleFilters={controls.handleToggleFilters}
        filterCount={activeCount}
        subIssuesShown={controls.subIssues}
        onToggleSubIssues={() => {
          controls.setSubIssues(!controls.subIssues);
        }}
      />
      {controls.filtersOpen ? (
        <FiltersPanel
          filters={controls.filters}
          onChange={controls.handleFiltersChange}
          labels={labels.data ?? []}
          owners={owners}
          fields={fields}
          activeCount={activeCount}
        />
      ) : null}
      {instead ?? (
        <IssueList
          model={list.model}
          error={list.error}
          refreshFailed={list.refreshFailed}
          what={what}
          loadingLabel={loadingLabel}
          skeletonRows={skeletonRows}
          emptyText={emptyText}
          filtered={filtered}
          onShowSubIssues={() => {
            controls.setSubIssues(true);
          }}
          onRetry={onRetry}
        />
      )}
    </>
  );
}
