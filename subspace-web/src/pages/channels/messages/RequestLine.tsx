import { cn } from "cn";

import { useNow } from "@/lib/hooks/use-now.ts";

import {
  byUrgency,
  progressLabel,
  replyCount,
  requestState,
} from "./request-label.ts";
import { RequestMark } from "./RequestMark.tsx";
import { findOfficer } from "./sender.ts";
import { ThreadLink } from "./ThreadLink.tsx";
import { readThreads } from "./threads.ts";
import { useUnsent } from "./use-send.ts";

import type { ChatLine } from "@/lib/irc/model.ts";
import type { Conversation } from "./conversation.ts";

export interface RequestLineProps {
  readonly conversation: Conversation;
  readonly line: ChatLine;
  /** The message's own, as this follows it in the order of Tab. */
  readonly tabIndex: -1 | 0;
}

/**
 * What came of a message: how the request in it stands, its replies, and
 * those of the reader that are not known to have arrived.
 */
export function RequestLine({
  conversation,
  line,
  tabIndex,
}: RequestLineProps) {
  const { fleet, view } = conversation;
  const id = line.id ?? "";
  const replies = readThreads(view.lines).get(id)?.length ?? 0;
  const officers = view.requests.get(id)?.officers.toSorted(byUrgency) ?? [];

  const unsent = useUnsent(conversation, id);

  const countOf = (status: "refused" | "unconfirmed") =>
    unsent.filter(({ result }) => result?.status === status).length;

  const refused = countOf("refused");
  const unconfirmed = countOf("unconfirmed");
  const isWaiting = refused + unconfirmed > 0;

  const now = useNow(
    officers.some(
      ({ active, stale, staleFrom }) =>
        !stale && (active || staleFrom !== null),
    ),
  );

  if (officers.length + replies === 0 && !isWaiting) return null;

  const progress = officers.map((officer) => {
    const name =
      findOfficer(fleet.officers, officer.officer)?.name ?? officer.officer;

    return `${name} · ${progressLabel(officer, line.time, now)}`;
  });

  const parts = [
    progress.join(", "),
    replies > 0 ? replyCount(replies) : "",
    refused > 0 ? `${replyCount(refused)} not sent` : "",
    unconfirmed > 0 ? `${replyCount(unconfirmed)} not confirmed` : "",
  ].filter(Boolean);

  return (
    <ThreadLink
      thread={id}
      tabIndex={tabIndex}
      className={cn(
        "mt-1 inline-flex min-h-[26px] max-w-full items-center gap-2 rounded-md text-[13px] hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-solid focus-visible:outline-ring max-md:min-h-11",
        isWaiting ? "text-warning" : "text-muted-foreground",
      )}
    >
      {officers.length === 0 ? null : (
        <RequestMark state={requestState(officers, now)} />
      )}
      <span className="min-w-0 wrap-anywhere">
        {parts.join(" · ")}
        <span className="sr-only">, open the thread</span>
      </span>
    </ThreadLink>
  );
}
