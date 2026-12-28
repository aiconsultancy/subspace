import { useServices } from "@/app/services-context.ts";
import { chatDraftKey, chatDraftsFor } from "@/integrations/chat/drafts.ts";

import { ThreadLink } from "./ThreadLink.tsx";

import type { Conversation } from "./conversation.ts";

export interface ReplyLinkProps {
  readonly conversation: Conversation;
  readonly sender: string;
  /** The thread to reply in. */
  readonly thread: string;
  readonly tabIndex: number;
  readonly className: string;
}

/** Opens a message's thread, ready to write in. */
export function ReplyLink({
  conversation,
  sender,
  thread,
  tabIndex,
  className,
}: ReplyLinkProps) {
  const chatDrafts = chatDraftsFor(useServices());

  return (
    <ThreadLink
      thread={thread}
      label={`Reply to ${sender}`}
      tabIndex={tabIndex}
      onClick={() => {
        chatDrafts.askFocus(chatDraftKey(conversation, thread));
      }}
      className={className}
    >
      Reply
    </ThreadLink>
  );
}
