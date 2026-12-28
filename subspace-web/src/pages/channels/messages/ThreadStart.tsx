import { MessageRow } from "./MessageRow.tsx";
import { MissingMessage } from "./MissingMessage.tsx";
import { PanelSection } from "./PanelSection.tsx";
import { RequestSteps } from "./RequestSteps.tsx";

import type { ChatLine } from "@/lib/irc/model.ts";
import type { Conversation } from "./conversation.ts";

export interface ThreadStartProps {
  readonly conversation: Conversation;
  /** The thread's first message; undefined while it is not loaded. */
  readonly first: ChatLine | undefined;
  readonly onLoad: () => void;
}

/** The message a thread is about, and how it stands when it asks something. */
export function ThreadStart({ conversation, first, onLoad }: ThreadStartProps) {
  if (first === undefined)
    return <MissingMessage conversation={conversation} onLoad={onLoad} />;

  return (
    <>
      <MessageRow
        conversation={conversation}
        line={first}
        continues={false}
        inThread
      />
      {conversation.view.requests.has(first.id ?? "") ? (
        <PanelSection heading="Status">
          <RequestSteps conversation={conversation} line={first} />
        </PanelSection>
      ) : null}
    </>
  );
}
