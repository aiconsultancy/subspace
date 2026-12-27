import { useReadRecord } from "@/integrations/chat/read-record.ts";

import { useWhileShown } from "./use-while-shown.ts";

import type { ChatLine } from "@/lib/irc/model.ts";

/**
 * Notes that the person has seen these replies of a thread, for Comms: call
 * it where they are on screen. The channel's own position does not move.
 */
export function useThreadRead(
  fleetId: string,
  channel: string,
  replies: readonly ChatLine[],
) {
  const record = useReadRecord();

  useWhileShown(() => {
    record.see(fleetId, channel, replies);
  });
}
