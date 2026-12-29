import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { useRef, useState } from "react";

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
  const results = useRef<HTMLElement>(null);

  const empty = log.directory.scoped && log.directory.data?.length === 0;
  const decisions = empty ? [] : list.data?.pages.flatMap((page) => page.items);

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
        current="Decisions"
        title="Decisions"
        linkedInitiativeId={log.directory.outsideProject?.initiativeId}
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
          projectUnnamed={!log.inProject && log.unnamed}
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
      {log.waiting === undefined ? null : (
        <Button
          variant="outline"
          aria-pressed={log.onlyWaiting}
          className="mb-4 w-full aria-pressed:bg-primary/12 aria-pressed:text-strong"
          onClick={log.handleToggleWaiting}
        >
          {log.waiting} waiting for you
        </Button>
      )}
      <RefreshNotice failed={list.data !== undefined && list.isRefetchError} />
      {/* Focus lands here from a button that goes with the empty state. */}
      <section
        ref={results}
        aria-label="Decision log"
        tabIndex={-1}
        className="rounded-lg outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
      >
        <DecisionList
          filters={filters}
          returnSearch={log.returnSearch}
          projectName={log.project?.name}
          projectMissing={log.projectMissing}
          decisions={countsError === null ? decisions : undefined}
          error={
            log.directory.scoped && !log.directory.data
              ? log.directory.error
              : (listError ?? countsError)
          }
          showProject={filters.project === null && log.severalProjects}
          hasMore={list.hasNextPage}
          loadingMore={list.isFetchingNextPage}
          moreError={list.isFetchNextPageError ? list.error : null}
          onMore={() => {
            void list.fetchNextPage();
          }}
          onRetry={() => {
            if (log.directory.scoped && !log.directory.data) {
              void log.directory.refetch();

              return;
            }

            void list.refetch();
            void counts.refetch();
          }}
          onClearFilters={() => {
            results.current?.focus();
            log.handleClearFilters();
          }}
          onAllProjects={
            !log.inProject && log.unnamed
              ? () => {
                  results.current?.focus();
                  change({ project: null }, { replace: false });
                }
              : undefined
          }
        />
      </section>
      {logging ? (
        <LogDecisionDrawer
          projects={log.loggable}
          initialProject={filters.project}
          returnSearch={log.returnSearch}
          onClose={() => {
            setLogging(false);
          }}
        />
      ) : null}
    </>
  );
}
