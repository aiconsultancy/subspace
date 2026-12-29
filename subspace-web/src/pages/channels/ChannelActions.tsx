import { useIdentity } from "@/integrations/identity/queries.ts";

import { CrewDiffs } from "./crew/CrewDiffs.tsx";
import { DetailsToggle } from "./messages/DetailsToggle.tsx";

import type { Channel } from "./channels.ts";

/** Actions for the current channel, including a ship's read-only crew view. */
export function ChannelActions({
  fleetId,
  channel,
  detailsShown,
  connected,
}: {
  readonly fleetId: string;
  readonly channel: Channel;
  readonly detailsShown: boolean;
  readonly connected: boolean;
}) {
  const { me } = useIdentity();
  const { captainIds } = channel;

  return (
    <>
      {captainIds === undefined ? null : (
        <CrewDiffs
          key={JSON.stringify([me.userId, fleetId, channel.id, captainIds])}
          ship={{ fleetId, shipId: channel.id, captainIds, userId: me.userId }}
          name={channel.name}
        />
      )}
      {connected ? <DetailsToggle open={detailsShown} /> : null}
    </>
  );
}
