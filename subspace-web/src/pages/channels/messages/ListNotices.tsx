import { useServices } from "@/app/services-context.ts";
import { chatDraftKey, chatDraftsFor } from "@/integrations/chat/drafts.ts";

import { ConnectionNotice } from "./ConnectionNotice.tsx";
import { ListNotice } from "./ListNotice.tsx";
import { readableText } from "./readable-text.ts";

import type { Conversation } from "./conversation.ts";

export interface ListNoticesProps {
  readonly conversation: Conversation;
  /** Without messages, the list itself says why there are none. */
  readonly hasMessages: boolean;
  readonly onJoin: () => void;
  /** Asks again for the messages that did not come. */
  readonly onRetry: () => void;
  /** The message that the address named was not found. */
  readonly isMissing: boolean;
  readonly onDismissMissing: () => void;
  readonly focusList: () => void;
}

/**
 * What the reader should know about the messages under it. The status elements
 * stay in the page, so that a notice is announced.
 */
export function ListNotices({
  conversation,
  hasMessages,
  onJoin,
  onRetry,
  isMissing,
  onDismissMissing,
  focusList,
}: ListNoticesProps) {
  const chatDrafts = chatDraftsFor(useServices());
  const { fleet, chat, view } = conversation;
  const { missed, refusal } = view;

  /** The message box takes the focus, and the messages where there is none. */
  const onLeave = () => {
    if (fleet.canMessage) chatDrafts.askFocus(chatDraftKey(conversation, null));
    else focusList();
  };

  return (
    <>
      <ConnectionNotice fleetName={fleet.name} chat={chat} onLeave={onLeave} />
      {/* oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- `output` may not hold paragraphs. */}
      <div role="status" className="shrink-0 empty:hidden">
        {hasMessages && refusal !== null ? (
          <ListNotice action="Join again" onAction={onJoin}>
            You are not in this channel. {readableText(refusal)}
          </ListNotice>
        ) : null}
        {hasMessages && missed ? (
          <ListNotice action="Try again" onAction={onRetry}>
            Some messages from while you were away did not load.
          </ListNotice>
        ) : null}
        {isMissing ? (
          <ListNotice action="Close" onAction={onDismissMissing}>
            The message was not found. It may be too old to load here.
          </ListNotice>
        ) : null}
      </div>
    </>
  );
}
