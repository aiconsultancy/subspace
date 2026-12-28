import { Link } from "@tanstack/react-router";
import { use } from "react";

import { ContentTabIndexContext } from "@/components/content/content-tab-index.ts";
import { textLinkClass } from "@/components/patterns/classes.ts";
import { foldName } from "@/lib/irc/names.ts";
import { channelsOf } from "@/pages/channels/channels.ts";

import type { FleetChannels } from "@/pages/channels/channels.ts";

export interface ChannelLinkProps {
  readonly fleet: FleetChannels;
  /** What a message calls the channel, such as `#example-beacon`. */
  readonly name: string;
}

/** A channel that a message names: a link when this page can open it. */
export function ChannelLink({ fleet, name }: ChannelLinkProps) {
  const tabIndex = use(ContentTabIndexContext);

  const channel = channelsOf(fleet).find(
    (known) => foldName(known.name) === foldName(name),
  );

  return channel === undefined ? (
    name
  ) : (
    <Link
      to="/channels/$fleet/$channel"
      params={{ fleet: fleet.id, channel: channel.id }}
      search={{ tab: "messages" }}
      tabIndex={tabIndex}
      className={textLinkClass}
    >
      {name}
    </Link>
  );
}
