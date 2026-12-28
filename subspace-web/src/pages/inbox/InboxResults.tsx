import { useRef, useState } from "react";
import { EmptyState } from "@/components/patterns/EmptyState.tsx";
import { useRowFocus } from "@/components/patterns/use-row-focus.ts";
import { Button } from "@/components/ui/button.tsx";
import { groupByRecord } from "./groups.ts";
import { InboxGroupControls } from "./InboxGroupControls.tsx";
import { InboxRow } from "./InboxRow.tsx";
import { InboxSelection } from "./InboxSelection.tsx";
import type { InboxGroup } from "./groups.ts";
import type { useInboxPage } from "./use-inbox-page.ts";

function shownOf({ newest, earlier }: InboxGroup, open: boolean) {
  return open ? [newest, ...earlier] : [newest];
}

export function InboxResults({
  page,
}: {
  readonly page: ReturnType<typeof useInboxPage>;
}) {
  const { scope, rows, busy, list, selection, unread } = page;
  const message = emptyMessage(page.filtered, unread);
  const more = useRef<HTMLButtonElement>(null);
  const empty = useRef<HTMLDivElement>(null);

  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const groups = groupByRecord(rows);

  const shown = groups.flatMap((group) =>
    shownOf(group, opened.has(group.key)),
  );

  function toggleGroup(key: string) {
    const next = new Set(opened);

    if (!next.delete(key)) next.add(key);
    setOpened(next);
  }

  // Show more can stay focused across several requests. Only the last
  // response tells us which title starts the final page. When all of it went
  // into groups that are shown already, the last row stands in.
  const last = new Set(page.data?.pages.at(-1)?.items);
  const added = shown.findIndex((item) => last.has(item));
  const first = added === -1 ? shown.length - 1 : added;

  const { list: container, handleFocus } = useRowFocus<HTMLDivElement>({
    scope,
    more: { button: more, first },
    empty,
  });

  return (
    <div
      ref={container}
      onFocusCapture={handleFocus}
      className="flex flex-col gap-3"
    >
      {rows.length === 0 ? (
        <div
          ref={empty}
          tabIndex={-1}
          className="focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
        >
          <EmptyState framed icon="inbox" heading={message.heading}>
            {message.detail}
          </EmptyState>
        </div>
      ) : null}
      {rows.length > 0 ? (
        <InboxSelection
          selection={selection}
          busy={busy || list.isFetching}
          more={list.hasNextPage}
        />
      ) : null}
      {rows.length > 0 ? (
        <ul
          aria-label="Notifications"
          className="divide-y divide-line overflow-hidden rounded-lg border border-line bg-card"
        >
          {groups.flatMap((group) => {
            const open = opened.has(group.key);

            return shownOf(group, open).map((item) => (
              <InboxRow
                key={item.id}
                item={item}
                selected={selection.selected.has(item.id)}
                actor={
                  item.actorUserId
                    ? page.people.get(item.actorUserId)
                    : undefined
                }
                onSelect={() => {
                  selection.toggle(item.id);
                }}
                busy={busy}
                onRead={() => {
                  page.changeReadState(item);
                }}
                onOpen={(newTab) => {
                  page.openTarget(item, newTab);
                }}
              >
                {item === group.newest && group.earlier.length > 0 ? (
                  <InboxGroupControls
                    group={group}
                    open={open}
                    busy={busy}
                    onToggle={() => {
                      toggleGroup(group.key);
                    }}
                    onRead={(ids) => {
                      selection.mark(true, ids);
                    }}
                  />
                ) : null}
              </InboxRow>
            ));
          })}
        </ul>
      ) : null}
      {list.hasNextPage ? (
        <Button
          ref={more}
          className="self-center aria-disabled:pointer-events-none aria-disabled:opacity-50"
          type="button"
          variant="outline"
          aria-disabled={list.isFetching || busy}
          onClick={() => {
            // Keep the button focusable during the fetch.
            if (list.isFetching || busy) return;

            void list.fetchNextPage({ cancelRefetch: false });
          }}
        >
          {list.isFetchNextPageError ? "Retry loading more" : "Show more"}
        </Button>
      ) : null}
    </div>
  );
}

function emptyMessage(filtered: boolean, unread: boolean) {
  if (filtered)
    return {
      heading: "No notifications match these filters",
      detail: "Change or clear the filters to see other notifications.",
    };

  if (unread)
    return {
      heading: "No unread notifications",
      detail: "Choose All to see notifications you have already read.",
    };

  return {
    heading: "No notifications",
    detail: "New notifications will appear here.",
  };
}
