import { readSender } from "./sender.ts";

import type { ChatLine } from "@/lib/irc/model.ts";
import type { Conversation } from "./conversation.ts";

export interface MessageRowProps {
  readonly conversation: Conversation;
  readonly line: ChatLine;
  /** It goes on under the name and time of the message before it. */
  readonly continues: boolean;
  /** In its thread's panel, which shows the progress and replies itself. */
  readonly inThread?: boolean;
}

/** One message: who said it, when, what, and what came of it. */
export function MessageRow({ conversation, line }: MessageRowProps) {
  return (
    <p>
      {readSender(conversation.fleet.officers, line).name} {line.text}
    </p>
  );
}
