import { useRef } from "react";

import { useLabels } from "@/integrations/issues/queries.ts";
import { activeFilterCount, noFilters } from "@/pages/issues/query.ts";

import { FiltersPanel } from "./FiltersPanel.tsx";
import { IssueList } from "./IssueList.tsx";
import { IssueToolbar } from "./IssueToolbar.tsx";
import { useOwnerFilterOptions } from "./use-owner-filter-options.ts";

import type { ReactNode } from "react";
import type { UrlSearchBoxHandle } from "@/components/patterns/UrlSearchBox.tsx";
import type { FiltersPanelProps } from "./FiltersPanel.tsx";
import type { ListControls } from "@/pages/issues/use-list-controls.ts";
import type { useIssueListView } from "@/pages/issues/use-issue-list.ts";

export interface IssueListSectionProps extends Pick<
  FiltersPanelProps,
  "fields" | "filters" | "onChange"
> {
  readonly controls: ListControls;
  readonly list: ReturnType<typeof useIssueListView>;
  readonly tabs: ReactNode;
  /** A control before the search (the project select). */
  readonly before?: ReactNode;
  readonly searchPlaceholder: string;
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
  filters,
  onChange,
  filtered,
  ownerProjects,
  instead,
  what,
  loadingLabel,
  skeletonRows,
  emptyText,
  onRetry,
}: IssueListSectionProps) {
  const search = useRef<UrlSearchBoxHandle>(null);
  const labels = useLabels(controls.filtersOpen);

  const owners = useOwnerFilterOptions(
    ownerProjects,
    controls.filtersOpen && fields.owner,
    filters.owner ?? "",
  );

  const activeCount = activeFilterCount(filters);

  return (
    <>
      <IssueToolbar
        tabs={tabs}
        before={before}
        searchRef={search}
        searchPlaceholder={searchPlaceholder}
        search={filters.q ?? ""}
        onSearch={(q) => {
          onChange({ q: q || undefined });
        }}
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
          filters={filters}
          onChange={onChange}
          onClear={() => {
            search.current?.reset();
            onChange(noFilters);
          }}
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
