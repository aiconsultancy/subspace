import { useIdentity } from "@/integrations/identity/queries.ts";
import { useLabels } from "@/integrations/issues/queries.ts";
import { useHumans } from "@/integrations/people/queries.ts";
import { activeFilterCount, isFiltered } from "@/pages/issues/query.ts";

import { FiltersPanel } from "./FiltersPanel.tsx";
import { IssueList } from "./IssueList.tsx";
import { IssueToolbar } from "./IssueToolbar.tsx";

import type { ReactNode } from "react";
import type { FilterFields } from "@/pages/issues/query.ts";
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
  instead,
  what,
  loadingLabel,
  skeletonRows,
  emptyText,
  onRetry,
}: IssueListSectionProps) {
  const { me } = useIdentity();
  const labels = useLabels(controls.filtersOpen);
  const people = useHumans(controls.filtersOpen && fields.owner);
  const { filters } = controls;

  const owners = (people.data ?? []).flatMap((person) =>
    person.id === me.userId
      ? []
      : [{ value: person.id, label: person.displayName }],
  );

  return (
    <>
      <IssueToolbar
        tabs={tabs}
        before={before}
        searchPlaceholder={searchPlaceholder}
        onSearch={controls.handleSearch}
        filtersOpen={controls.filtersOpen}
        onToggleFilters={controls.handleToggleFilters}
        filterCount={activeFilterCount(filters, fields)}
        subIssuesShown={controls.subIssues}
        onToggleSubIssues={() => {
          controls.setSubIssues(!controls.subIssues);
        }}
      />
      {controls.filtersOpen ? (
        <FiltersPanel
          filters={filters}
          onChange={controls.handleFiltersChange}
          labels={labels.data ?? []}
          owners={owners}
          fields={fields}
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
          filtered={isFiltered(filters, fields)}
          onShowSubIssues={() => {
            controls.setSubIssues(true);
          }}
          onRetry={onRetry}
        />
      )}
    </>
  );
}
