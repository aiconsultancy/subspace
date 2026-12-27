import type { ChatLine } from "@/lib/irc/model.ts";

/**
 * Notes that the person has seen these replies of a thread, for Comms: call
 * it where they are on screen.
 */
export function useThreadRead(
  _fleetId: string,
  _channel: string,
  _replies: readonly ChatLine[],
) {
  // Comms keeps the record.
}
