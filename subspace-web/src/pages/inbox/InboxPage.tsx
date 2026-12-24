import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { Button } from "@/components/ui/button.tsx";

import { InboxFilters } from "./InboxFilters.tsx";
import { InboxHeader } from "./InboxHeader.tsx";
import { InboxResults } from "./InboxResults.tsx";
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
      <div className="flex flex-col gap-3">
        <InboxFilters
          busy={busy}
          groups={page.groups}
          filtered={filtered}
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
        {data !== undefined && list.hasNextPage ? (
          <Button
            className="self-center"
            type="button"
            variant="outline"
            disabled={list.isFetching || busy}
            onClick={() => {
              void list.fetchNextPage({ cancelRefetch: false });
            }}
          >
            {list.isFetchNextPageError ? "Retry loading more" : "Show more"}
          </Button>
        ) : null}
      </div>
    </>
  );
}
