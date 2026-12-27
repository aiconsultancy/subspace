import { useReadRecord } from "@/integrations/chat/read-record.ts";

import { readSender } from "./sender.ts";
import { isTabShown, useScreenCheck } from "./use-screen-check.ts";

import type { ChatLine } from "@/lib/irc/model.ts";
import type { FleetChannels } from "@/pages/channels/channels.ts";

/**
 * Notes that the person has seen these replies of a thread, for Comms: call
 * it where they are on screen. The channel's own position does not move.
 * What officers say is left out, as Comms never counts it and the record
 * holds only so many.
 */
export function useThreadRead(
  { id, officers }: Pick<FleetChannels, "id" | "officers">,
  channel: string,
  replies: readonly ChatLine[],
) {
  const record = useReadRecord();

  useScreenCheck(() => {
    if (isTabShown())
      record.see(
        id,
        channel,
        replies.filter((line) => readSender(officers, line).kind === "human"),
      );
  });
}
