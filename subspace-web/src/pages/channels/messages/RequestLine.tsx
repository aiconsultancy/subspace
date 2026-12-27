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

import type { ChatLine } from "@/lib/irc/model.ts";
import type { Conversation } from "./conversation.ts";

export interface RequestLineProps {
  readonly conversation: Conversation;
  readonly line: ChatLine;
}

/** What came of a message: how the request in it stands, and its replies. */
export function RequestLine({ conversation, line }: RequestLineProps) {
  const { fleet, view } = conversation;
  const id = line.id ?? "";
  const replies = readThreads(view.lines).get(id)?.length ?? 0;
  const officers = view.requests.get(id)?.officers.toSorted(byUrgency) ?? [];

  const now = useNow(
    officers.some(
      ({ active, stale, staleFrom }) =>
        !stale && (active || staleFrom !== null),
    ),
  );

  if (officers.length + replies === 0) return null;

  const progress = officers.map((officer) => {
    const name =
      findOfficer(fleet.officers, officer.officer)?.name ?? officer.officer;

    return `${name} · ${progressLabel(officer, line.time, now)}`;
  });

  return (
    <ThreadLink
      thread={id}
      className="mt-1 inline-flex min-h-[26px] max-w-full items-center gap-2 rounded-md text-[13px] text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-solid focus-visible:outline-ring max-md:min-h-11"
    >
      {officers.length === 0 ? null : (
        <RequestMark state={requestState(officers, now)} />
      )}
      <span className="min-w-0 wrap-anywhere">
        {progress.join(", ")}
        {progress.length > 0 && replies > 0 ? " · " : null}
        {replies > 0 ? replyCount(replies) : null}
        <span className="sr-only">, open the thread</span>
      </span>
    </ThreadLink>
  );
}
