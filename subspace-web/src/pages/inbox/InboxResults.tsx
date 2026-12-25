import { useLayoutEffect, useRef } from "react";
import { EmptyState } from "@/components/patterns/EmptyState.tsx";
import { Button } from "@/components/ui/button.tsx";
import { InboxRow } from "./InboxRow.tsx";
import { InboxSelection } from "./InboxSelection.tsx";
import type { FocusEvent } from "react";
import type { useInboxPage } from "./use-inbox-page.ts";

/** Follow a removed row or paging button only if focus has not moved to another control. */
export function InboxResults({
  page,
}: {
  readonly page: ReturnType<typeof useInboxPage>;
}) {
  const { scope, rows, busy, list, selection, unread } = page;
  const message = emptyMessage(page.filtered, unread);
  const container = useRef<HTMLDivElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  const empty = useRef<HTMLDivElement>(null);

  const last = useRef<{
    scope: string;
    target: Element;
    index: number | "more";
  } | null>(null);

  function handleFocus(event: FocusEvent<HTMLElement>) {
    if (event.target === more.current) {
      last.current = { scope, target: event.target, index: "more" };

      return;
    }

    const row = event.target.closest("li");
    last.current = row
      ? {
          scope,
          target: row,
          index: Array.from(event.currentTarget.querySelectorAll("li")).indexOf(
            row,
          ),
        }
      : null;
  }

  useLayoutEffect(() => {
    const prior = last.current;
    const root = container.current;

    if (!prior || !root || prior.target.isConnected) return;

    last.current = null;

    if (scope !== prior.scope || document.activeElement !== document.body)
      return;

    // Show more can stay focused across several requests. Only the last
    // response tells us which title starts the final page.
    const index =
      prior.index === "more"
        ? rows.length - (page.data?.pages.at(-1)?.items.length ?? 0)
        : prior.index;

    const entries = root.querySelectorAll("li");
    const next = entries[Math.min(index, entries.length - 1)];

    const destination =
      next?.querySelector<HTMLElement>("a,span[tabindex='-1']") ??
      empty.current;

    destination?.focus();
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
          {rows.map((item) => (
            <InboxRow
              key={item.id}
              item={item}
              selected={selection.selected.has(item.id)}
              actor={
                item.actorUserId ? page.people.get(item.actorUserId) : undefined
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
            />
          ))}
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
