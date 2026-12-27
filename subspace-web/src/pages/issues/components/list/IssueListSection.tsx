import { useCallback } from "react";

import { useLabels } from "@/integrations/issues/queries.ts";
import { activeFilterCount, noFilters } from "@/pages/issues/query.ts";

import { FiltersPanel } from "./FiltersPanel.tsx";
import { IssueList } from "./IssueList.tsx";
import { IssueToolbar } from "./IssueToolbar.tsx";
import { usePeopleFilterOptions } from "./use-people-filter-options.ts";

import type { ReactNode } from "react";
import type { SearchDraft } from "@/components/patterns/use-search-draft.ts";
import type { FiltersPanelProps } from "./FiltersPanel.tsx";
import type { ListControls } from "@/pages/issues/use-list-controls.ts";
import type { useIssueListView } from "@/pages/issues/use-issue-list.ts";

export interface IssueListSectionProps extends Pick<
  FiltersPanelProps,
  "fields" | "filters" | "onChange" | "trackersOnly"
> {
  readonly controls: ListControls;
  readonly hideSubIssuesToggle?: boolean | undefined;
  readonly list: ReturnType<typeof useIssueListView>;
  readonly tabs: ReactNode;
  /** A control before the search (the project select). */
  readonly before?: ReactNode;
  readonly search: SearchDraft;
  readonly searchPlaceholder: string;
  readonly filtered: boolean;
  /** The projects whose people the filters offer. */
  readonly peopleProjects: readonly string[];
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
  hideSubIssuesToggle,
  list,
  tabs,
  before,
  search,
  searchPlaceholder,
  fields,
  trackersOnly,
  filters,
  onChange,
  filtered,
  peopleProjects,
  instead,
  what,
  loadingLabel,
  skeletonRows,
  emptyText,
  onRetry,
}: IssueListSectionProps) {
  const labels = useLabels(controls.filtersOpen);

  const people = usePeopleFilterOptions(
    peopleProjects,
    controls.filtersOpen && (fields.owner || fields.assignee),
    filters.assignee,
    filters.owner,
  );

  const activeCount = activeFilterCount(filters);
  const { setSubIssues } = controls;

  const handleShowSubIssues = useCallback(() => {
    setSubIssues(true);
  }, [setSubIssues]);

  function handleClearFilters() {
    search.clear();
    onChange(noFilters);
  }

  return (
    <>
      <IssueToolbar
        tabs={tabs}
        before={before}
        searchPlaceholder={searchPlaceholder}
        search={search}
        searchLabel={trackersOnly ? "Search trackers" : "Search issues"}
        filtersOpen={controls.filtersOpen}
        onToggleFilters={controls.handleToggleFilters}
        onClearFilters={handleClearFilters}
        filterCount={activeCount}
        subIssuesShown={controls.subIssues}
        onToggleSubIssues={
          hideSubIssuesToggle
            ? undefined
            : () => {
                controls.setSubIssues(!controls.subIssues);
              }
        }
      />
      {controls.filtersOpen ? (
        <FiltersPanel
          filters={filters}
          onChange={onChange}
          onClear={handleClearFilters}
          labels={labels.data ?? []}
          assignees={people.assignees}
          owners={people.owners}
          fields={fields}
          trackersOnly={trackersOnly}
          activeCount={activeCount}
        />
      ) : null}
      {/* Reset pending move notices when the manual ordering scope changes. */}
      {instead ?? (
        <IssueList
          key={list.manualProject ?? "automatic"}
          model={list.model}
          manualProject={list.manualProject}
          error={list.error}
          refreshFailed={list.refreshFailed}
          what={what}
          loadingLabel={loadingLabel}
          skeletonRows={skeletonRows}
          emptyText={emptyText}
          filtered={filtered}
          onShowSubIssues={handleShowSubIssues}
          onToggleTracker={controls.handleToggleTracker}
          trackersOnly={trackersOnly}
          onRetry={onRetry}
        />
      )}
    </>
  );
}
