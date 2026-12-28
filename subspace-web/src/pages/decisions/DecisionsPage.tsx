import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { useState } from "react";

import { Button } from "@/components/ui/button.tsx";
import { ReadOnlyNotice } from "@/components/patterns/ReadOnlyNotice.tsx";
import { ProjectPageHeader } from "@/pages/projects/ProjectPageHeader.tsx";
import { useDecisionLog } from "./use-decision-log.ts";
import { DecisionList } from "./components/DecisionList.tsx";
import { FilterBar } from "./components/FilterBar.tsx";
import { LogDecisionDrawer } from "./components/LogDecisionDrawer.tsx";
import { StatusTabs } from "./components/StatusTabs.tsx";

/**
 * The decisions log: status tabs with counts, filters kept in the address,
 * rows newest first with "Show more", and the Log a decision drawer.
 */
export function DecisionsPage() {
  const log = useDecisionLog();
  const { filters, list, counts, change } = log;
  const [logging, setLogging] = useState(false);

  const decisions = list.data?.pages.flatMap((page) => page.items);

  // A failed first read shows the problem; "Try again" shows the skeleton.
  const listError =
    list.isError && list.data === undefined && !list.isFetching
      ? list.error
      : null;

  const countsError =
    counts.isError && counts.data === undefined && !counts.isFetching
      ? counts.error
      : null;

  return (
    <>
      <ProjectPageHeader
        project={log.project}
        current="Decisions"
        title="Decisions"
        description="What was decided, by whom and why, for the projects you can see."
        actions={
          log.loggable.length > 0 ? (
            <Button
              size="sm"
              onClick={() => {
                setLogging(true);
              }}
            >
              Log a decision
            </Button>
          ) : undefined
        }
      />
      {log.viewOnly.length > 0 ? (
        <ReadOnlyNotice initiative={log.viewOnly.join(", ")} />
      ) : null}
      <div className="@container mb-4 flex flex-wrap items-center gap-x-4 gap-y-3">
        <StatusTabs
          status={filters.status}
          counts={counts.data}
          onChange={log.handleStatusChange}
        />
        <FilterBar
          filters={filters}
          search={log.search}
          projects={log.projectChoices}
          onChange={change}
          onClear={log.handleClearFilters}
          moreStatuses={
            <StatusTabs
              folded
              status={filters.status}
              counts={counts.data}
              onChange={log.handleStatusChange}
            />
          }
        />
      </div>
      <RefreshNotice failed={list.data !== undefined && list.isRefetchError} />
      <DecisionList
        filters={filters}
        projectName={log.project?.name}
        decisions={countsError === null ? decisions : undefined}
        error={listError ?? countsError}
        showProject={filters.project === null && log.severalProjects}
        hasMore={list.hasNextPage}
        loadingMore={list.isFetchingNextPage}
        moreError={list.isFetchNextPageError ? list.error : null}
        onMore={() => {
          void list.fetchNextPage();
        }}
        onRetry={() => {
          void list.refetch();
          void counts.refetch();
        }}
        onClearFilters={log.handleClearFilters}
      />
      {logging ? (
        <LogDecisionDrawer
          projects={log.loggable}
          initialProject={filters.project}
          onClose={() => {
            setLogging(false);
          }}
        />
      ) : null}
    </>
  );
}
