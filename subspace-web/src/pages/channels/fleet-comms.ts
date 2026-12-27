import type { ChannelView } from "@/lib/irc/channel-log.ts";
import type { ChatStatus } from "@/lib/irc/chat-client.ts";

/**
 * How much Comms knows of a fleet's messages. Only of a fleet that is
 * `ready` can it say that there are none.
 */
export type FleetComms = "loading" | "missing" | "offline" | "ready";

/** Reads it from the fleet's chat and channels; a chat that is not open yet is null. */
export function fleetComms(
  status: ChatStatus | null,
  views: readonly Pick<ChannelView, "lines" | "older" | "refusal">[],
): FleetComms {
  if (status?.state === "offline") return "offline";

  if (
    views.some(({ older, refusal }) => older === "failed" || refusal !== null)
  )
    return "missing";

  // Later pages load too, but then there are lines already.
  return views.length === 0 ||
    views.some(({ lines, older }) => older === "loading" && lines.length === 0)
    ? "loading"
    : "ready";
}
