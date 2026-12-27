/** Channel status types, picked from the generated API schema. */
import type { components, operations } from "@/lib/api/generated/schema.d.ts";

/** One channel of `GET /fleets/{fleetId}/channel-statuses`: a ship, or Starbase when `shipId` is null. */
export type ChannelStatus =
  operations["fleets.channelStatuses"]["responses"][200]["content"]["application/json"]["items"][number];

/** One revision of a channel's status. */
export type ChannelBriefing = components["schemas"]["ChannelBriefing"];

/** Something a channel needs from the signed-in person. */
export type ChannelRequest = components["schemas"]["ChannelAction"];
