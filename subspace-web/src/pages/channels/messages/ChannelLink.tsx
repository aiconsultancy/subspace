import { Link } from "@tanstack/react-router";

import { textLinkClass } from "@/components/patterns/classes.ts";
import { foldName } from "@/lib/irc/message.ts";

import type { FleetChannels } from "@/pages/channels/channels.ts";

export interface ChannelLinkProps {
  readonly fleet: FleetChannels;
  /** What a message calls the channel, such as `#example-beacon`. */
  readonly name: string;
}

/** A channel that a message names: a link when this page can open it. */
export function ChannelLink({ fleet, name }: ChannelLinkProps) {
  const channel = [fleet.starbase, fleet.command, ...fleet.ships].find(
    (known) => foldName(known.name) === foldName(name),
  );

  return channel === undefined ? (
    name
  ) : (
    <Link
      to="/channels/$fleet/$channel"
      params={{ fleet: fleet.id, channel: channel.id }}
      search={{ tab: "messages" }}
      className={textLinkClass}
    >
      {name}
    </Link>
  );
}
