import { EmptyState } from "@/components/patterns/EmptyState.tsx";
import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { Button } from "@/components/ui/button.tsx";

import { InboxFilters } from "./InboxFilters.tsx";
import { InboxRow } from "./InboxRow.tsx";
import { useInboxPage } from "./use-inbox-page.ts";

export function InboxPage() {
  const page = useInboxPage();

  const {
    busy,
    count,
    data,
    denied,
    error,
    filtered,
    list,
    rows,
    search,
    unread,
  } = page;

  return (
    <>
      <PageHeader
        title="Inbox"
        width="wide"
        actions={
          denied ? null : (
            <Button
              type="button"
              variant="outline"
              disabled={busy || count === 0}
              onClick={() => {
                page.markMatchingRead();
              }}
            >
              {filtered ? "Mark matching as read" : "Mark all as read"}
            </Button>
          )
        }
      />
      <div className="flex flex-col gap-3">
        <InboxFilters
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
        {data !== undefined && rows.length === 0 ? (
          <EmptyState
            framed
            icon="inbox"
            heading={unread ? "No unread notifications" : "No notifications"}
          />
        ) : null}
        {rows.length > 0 ? (
          <ul
            aria-label="Notifications"
            className="divide-y divide-line overflow-hidden rounded-lg border border-line bg-card"
          >
            {rows.map((item) => (
              <InboxRow
                key={item.id}
                item={item}
                busy={busy}
                onRead={() => {
                  page.changeReadState(item);
                }}
                onOpen={() => {
                  page.openTarget(item);
                }}
              />
            ))}
          </ul>
        ) : null}
        {data !== undefined && list.hasNextPage ? (
          <Button
            className="self-center"
            type="button"
            variant="outline"
            disabled={list.isFetching}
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
