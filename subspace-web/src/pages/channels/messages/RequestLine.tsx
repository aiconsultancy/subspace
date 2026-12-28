import { cn } from "cn";

import { chatDraftKey } from "@/integrations/chat/drafts.ts";
import { useChatDraft } from "@/integrations/chat/use-chats.ts";

import { replyCount } from "./request-label.ts";
import { RequestMark } from "./RequestMark.tsx";
import { ThreadLink } from "./ThreadLink.tsx";
import { readThreads } from "./threads.ts";
import { useOfficerReports } from "./use-officer-reports.ts";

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
  const id = line.id ?? "";
  const replies = readThreads(conversation.view.lines).get(id)?.length ?? 0;
  const { reports, state } = useOfficerReports(conversation, line);
  const { unsent } = useChatDraft(chatDraftKey(conversation, id));

  const countOf = (status: "refused" | "unconfirmed") =>
    unsent.filter(({ result }) => result?.status === status).length;

  const refused = countOf("refused");
  const unconfirmed = countOf("unconfirmed");
  const isWaiting = refused + unconfirmed > 0;

  if (reports.length + replies === 0 && !isWaiting) return null;

  const parts = [
    reports.map(({ name, label }) => `${name} · ${label}`).join(", "),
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
      {reports.length === 0 ? null : <RequestMark state={state} />}
      <span className="min-w-0 wrap-anywhere">
        {parts.join(" · ")}
        <span className="sr-only">, open the thread</span>
      </span>
    </ThreadLink>
  );
}
