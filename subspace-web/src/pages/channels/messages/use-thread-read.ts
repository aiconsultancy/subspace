import { useReadRecord } from "@/integrations/chat/read-record.ts";

import { readSender } from "./sender.ts";
import { isTabShown, useScreenCheck } from "./use-screen-check.ts";

import type { ChatLine } from "@/lib/irc/model.ts";
import type { Conversation } from "./conversation.ts";

/**
 * Notes that the person has seen these replies of a thread, for Comms: call
 * it where they are on screen. The channel's own position does not move.
 * What officers say is left out, as Comms never counts it and the record
 * holds only so many.
 */
export function useThreadRead(
  { fleet, channel }: Pick<Conversation, "channel" | "fleet">,
  replies: readonly ChatLine[],
) {
  const record = useReadRecord();

  useScreenCheck(() => {
    if (isTabShown())
      record.see([
        {
          fleet,
          channel,
          lines: replies.filter(
            (line) => readSender(fleet.officers, line).kind === "human",
          ),
        },
      ]);
  });
}
