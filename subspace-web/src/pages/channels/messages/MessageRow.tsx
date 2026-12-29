import { MessageActions } from "./MessageActions.tsx";
import { MessageArticle } from "./MessageArticle.tsx";
import { MessageGutter } from "./MessageGutter.tsx";
import { MessageHeading } from "./MessageHeading.tsx";
import { MessageText } from "./MessageText.tsx";
import { Reactions } from "./Reactions.tsx";
import { RequestLine } from "./RequestLine.tsx";
import { readSender } from "./sender.ts";

import type { ChatLine } from "@/lib/irc/model.ts";
import type { Conversation } from "./conversation.ts";
import type { OnReact } from "./Reactions.tsx";

export interface MessageRowProps {
  readonly conversation: Conversation;
  readonly line: ChatLine;
  /** It goes on under the name and time of the message before it. */
  readonly continues: boolean;
  /** In its thread's panel, which shows the progress and replies itself. */
  readonly inThread?: boolean;
  readonly selected?: boolean;
  readonly openReplies?: (() => void) | undefined;
  /**
   * -1 for all but one in a list where the arrow keys go from one to the
   * next; what is in the message has the same.
   */
  readonly tabIndex?: -1 | 0;
}

/** One message: who said it, when, what, and what came of it. */
export function MessageRow({
  conversation,
  line,
  continues,
  inThread = false,
  selected = false,
  openReplies,
  tabIndex = 0,
}: MessageRowProps) {
  const { fleet, channel, chat, view } = conversation;
  const { id } = line;
  const sender = readSender(fleet.officers, line);
  const time = new Date(line.time).toISOString();
  const groups = view.reactions.get(id ?? "") ?? [];

  // Officers act on a reaction, so only those who may message them can react.
  const onReact: OnReact | null =
    id === null || !fleet.canMessage
      ? null
      : (reaction, add) => {
          chat.react(channel.name, id, reaction, add);
        };

  return (
    <MessageArticle
      from={sender.name}
      continues={continues}
      inThread={inThread}
      selected={selected}
      openReplies={openReplies}
      tabIndex={tabIndex}
    >
      <MessageGutter sender={sender} time={time} continues={continues} />
      <div className="min-w-0 flex-1">
        {onReact === null ? null : (
          <MessageActions
            conversation={conversation}
            sender={sender.name}
            thread={inThread ? null : id}
            groups={groups}
            onReact={onReact}
          />
        )}
        {continues ? null : <MessageHeading sender={sender} time={time} />}
        <div className={line.kind === "action" ? "italic" : undefined}>
          <MessageText fleet={fleet} text={line.text} />
        </div>
        <Reactions
          officers={fleet.officers}
          groups={groups}
          onReact={onReact}
          isOffline={!view.joined}
        />
        {inThread ? null : (
          <RequestLine conversation={conversation} line={line} />
        )}
      </div>
    </MessageArticle>
  );
}
