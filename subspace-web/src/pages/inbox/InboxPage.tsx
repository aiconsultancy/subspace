import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";

import { InboxFilters } from "./InboxFilters.tsx";
import { InboxHeader } from "./InboxHeader.tsx";
import { InboxResults } from "./InboxResults.tsx";
import { inboxSummary } from "./filters.ts";
import { useInboxPage } from "./use-inbox-page.ts";

export function InboxPage() {
  const page = useInboxPage();
  const { selection } = page;

  const { busy, count, data, denied, error, filtered, list, search, unread } =
    page;

  return (
    <>
      <InboxHeader
        scope={page.scope}
        uncertain={page.countUncertain}
        count={count}
        filtered={filtered}
        denied={denied}
        disabled={busy || selection.selected.size > 0}
        onMark={() => {
          page.markMatchingRead();
        }}
      />
      <div className="@container flex flex-col gap-3">
        <InboxFilters
          busy={busy}
          groups={page.groups}
          filterCount={page.filterCount}
          onClear={() => {
            page.changeFilters(
              { ...(!unread && { view: "all" }), important: false },
              true,
            );
          }}
          count={count}
          importantCount={page.importantCount}
          search={search}
          onChange={(next) => {
            page.changeFilters(next);
          }}
        />
        <output aria-label="Inbox results" className="sr-only">
          {data === undefined ? null : inboxSummary(search, page.rows.length)}
        </output>
        <RefreshNotice failed={data !== undefined && list.isRefetchError} />
        {page.actionError ? (
          <p role="alert" className="text-sm text-danger">
            {page.actionError}
          </p>
        ) : null}
        {data === undefined && error ? (
          <ProblemState
            error={error}
            what="inbox"
            onRetry={() => {
              page.retry();
            }}
          />
        ) : null}
        {data === undefined && !error ? (
          <Skeleton variant="block" height={260} label="Loading the inbox" />
        ) : null}
        {data === undefined ? null : <InboxResults page={page} />}
      </div>
    </>
  );
}
