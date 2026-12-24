import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { useRef } from "react";

import { useNearViewport } from "@/components/content/use-near-viewport.ts";
import { DateText } from "@/components/patterns/DateText.tsx";
import { Button } from "@/components/ui/button.tsx";
import { useDecision } from "@/integrations/decisions/queries.ts";
import { useIssue } from "@/integrations/issues/queries.ts";

import { typeLabels } from "./filters.ts";

import type { NotificationItem } from "@/integrations/notifications/types.ts";

function IssueKey({ id }: { readonly id: string }) {
  const issue = useIssue(id);

  return issue.isError ? null : issue.data?.identifier;
}

function DecisionKey({ id }: { readonly id: string }) {
  const decision = useDecision(id);

  return decision.isError ? null : decision.data?.identifier;
}

function notificationLink(item: NotificationItem) {
  if (item.decisionId)
    return {
      to: "/decisions/$decisionId",
      params: { decisionId: item.decisionId },
    } as const;

  if (item.issueId)
    return {
      to: "/issues/$issueKey",
      params: { issueKey: item.issueId },
    } as const;

  return null;
}

export function InboxRow({
  item,
  selected,
  onSelect,
  actor,
  busy,
  onOpen,
  onRead,
}: {
  readonly actor: string | undefined;
  readonly selected: boolean;
  readonly onSelect: () => void;
  readonly item: NotificationItem;
  readonly busy: boolean;
  readonly onOpen: (newTab: boolean) => void;
  readonly onRead: () => void;
}) {
  const ref = useRef<HTMLLIElement>(null);
  const near = useNearViewport(ref, true);
  const sender = actor ?? (item.actorKind === "human" ? "Person" : "Agent");
  const action = item.isRead ? "Mark unread" : "Mark read";

  const target = notificationLink(item);

  return (
    <li
      ref={ref}
      className={cn(
        "flex items-start gap-4 px-4 py-3",
        selected ? "bg-select" : !item.isRead && "bg-hair",
      )}
    >
      <input
        type="checkbox"
        aria-label={`Select ${item.title}`}
        checked={selected}
        onChange={onSelect}
        disabled={busy}
        className="mt-1 size-4 shrink-0 accent-primary focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
      />
      <div className="flex min-w-0 flex-1 flex-col items-start gap-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          {near && item.decisionId ? (
            <DecisionKey id={item.decisionId} />
          ) : null}
          {near && !item.decisionId && item.issueId ? (
            <IssueKey id={item.issueId} />
          ) : null}
          <span>{typeLabels[item.type]}</span>
          {item.actorKind ? (
            <span className="wrap-anywhere">
              {sender}
              {actor && item.actorKind === "agent" ? " (agent)" : null}
            </span>
          ) : null}
          <DateText value={item.createdAt} format="datetime" />
          {item.isRead ? null : (
            <span className="font-semibold text-primary">Unread</span>
          )}
        </div>
        {target ? (
          <Link
            to={target.to}
            params={target.params}
            hash={item.commentId === null ? "" : `comment-${item.commentId}`}
            preload={false}
            onClick={(event) => {
              if (event.altKey) return;

              const elsewhere =
                event.metaKey || event.ctrlKey || event.shiftKey;

              if (!elsewhere || busy) event.preventDefault();

              if (!busy) onOpen(elsewhere);
            }}
            onAuxClick={(event) => {
              if (event.button === 1 && !busy) onOpen(true);
            }}
            className="max-w-full rounded-sm text-left font-semibold wrap-anywhere text-strong underline underline-offset-2 hover:text-primary focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
          >
            {item.title}
          </Link>
        ) : (
          <span
            tabIndex={-1}
            className="focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
          >
            {item.title}
          </span>
        )}
        <p className="text-sm wrap-anywhere text-muted-foreground">
          {item.body}
        </p>
      </div>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={busy}
        aria-label={`${action}: ${item.title}`}
        onClick={onRead}
      >
        {action}
      </Button>
    </li>
  );
}
