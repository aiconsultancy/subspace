import { useLayoutEffect, useRef } from "react";
import { EmptyState } from "@/components/patterns/EmptyState.tsx";
import { InboxRow } from "./InboxRow.tsx";
import { InboxSelection } from "./InboxSelection.tsx";
import type { FocusEvent } from "react";
import type { useInboxPage } from "./use-inbox-page.ts";

/** Follow a removed row only if focus has not moved to another control. */
export function InboxResults({
  page,
}: {
  readonly page: ReturnType<typeof useInboxPage>;
}) {
  const { scope, rows, busy, list, selection, unread } = page;
  const container = useRef<HTMLDivElement>(null);
  const empty = useRef<HTMLDivElement>(null);

  const last = useRef<{ scope: string; target: Element; index: number } | null>(
    null,
  );

  function handleFocus(event: FocusEvent<HTMLDivElement>) {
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
    const entries = root.querySelectorAll("li");
    const next = entries[Math.min(prior.index, entries.length - 1)];

    const destination =
      next?.querySelector<HTMLElement>("a,button:not(:disabled)") ??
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
          aria-live="polite"
          tabIndex={-1}
          className="focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
        >
          <EmptyState
            framed
            icon="inbox"
            heading={unread ? "No unread notifications" : "No notifications"}
          />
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
    </div>
  );
}
