import { chatDraftKey } from "@/integrations/chat/drafts.ts";
import { useChatDraft } from "@/integrations/chat/use-chats.ts";

import { ReplySummary } from "./ReplySummary.tsx";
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
}

/**
 * What came of a message: how the request in it stands, its replies, and
 * those of the reader that are not known to have arrived.
 */
export function RequestLine({ conversation, line }: RequestLineProps) {
  const id = line.id ?? "";
  const answers = readThreads(conversation.view.lines).get(id) ?? [];
  const replies = answers.length;
  const { reports, state } = useOfficerReports(conversation, line);
  const { unsent } = useChatDraft(chatDraftKey(conversation, id));

  const countOf = (status: "refused" | "unconfirmed") =>
    unsent.filter(({ result }) => result?.status === status).length;

  const refused = countOf("refused");
  const unconfirmed = countOf("unconfirmed");
  const isWaiting = refused + unconfirmed > 0;

  if (reports.length + replies === 0 && !isWaiting) return null;

  const status = reports
    .map(({ name, label }) => `${name} · ${label}`)
    .join(", ");

  const delivery = [
    refused > 0 ? `${replyCount(refused)} not sent` : "",
    unconfirmed > 0 ? `${replyCount(unconfirmed)} not confirmed` : "",
  ]
    .filter(Boolean)
    .join(" · ");

  const className = `mt-1 inline-flex min-h-8 max-w-full flex-wrap items-center gap-x-2 gap-y-1 rounded-md text-[13px] ${isWaiting ? "text-warning" : "text-muted-foreground"}`;

  const summary = (
    <>
      {reports.length === 0 ? null : <RequestMark state={state} />}
      {reports.length > 0 || isWaiting ? (
        <span className="min-w-0 wrap-anywhere">
          {[status, delivery].filter(Boolean).join(" · ")}
        </span>
      ) : null}
    </>
  );

  if (replies === 0)
    return (
      <span role="note" aria-label="Request status" className={className}>
        {summary}
        {reports.length > 0 && !conversation.fleet.canMessage ? (
          <ThreadLink
            thread={id}
            className="inline-flex min-h-8 items-center rounded-sm font-semibold text-link hover:underline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-solid focus-visible:outline-ring max-md:min-h-11"
          >
            View request
          </ThreadLink>
        ) : null}
      </span>
    );

  return (
    <ThreadLink
      thread={id}
      className={`${className} hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-solid focus-visible:outline-ring max-md:min-h-11`}
    >
      <ReplySummary officers={conversation.fleet.officers} answers={answers} />
      {summary}
      <span className="sr-only">Open the thread</span>
    </ThreadLink>
  );
}
