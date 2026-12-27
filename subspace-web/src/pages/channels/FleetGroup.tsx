import { cn } from "cn";
import { useState } from "react";

import { Icon } from "@/components/patterns/Icon.tsx";

import { ChannelRow } from "./ChannelRow.tsx";
import { hasStatus } from "./channels.ts";
import { FleetConnection } from "./FleetConnection.tsx";
import { listCaptionClass, listRowClass } from "./list-row.ts";
import { openRequests } from "./requests.ts";

import type { ChannelStatus } from "@/integrations/channels/types.ts";
import type { Channel, FleetChannels } from "./channels.ts";
import type { FleetMessage } from "./use-comms.ts";

export interface FleetGroupProps {
  readonly fleet: FleetChannels;
  /** Undefined until they are read. */
  readonly statuses: readonly ChannelStatus[] | undefined;
  /** The mentions and replies in its channels. */
  readonly messages: readonly FleetMessage[];
}

/** A fleet's channels under its name, which folds them away. */
export function FleetGroup({ fleet, statuses, messages }: FleetGroupProps) {
  const [open, setOpen] = useState(true);

  const row = (channel: Channel) => {
    const own = statuses?.filter((status) => hasStatus(channel, status)) ?? [];

    return (
      <ChannelRow
        key={channel.id}
        fleetId={fleet.id}
        channel={channel}
        requests={openRequests(own).length}
        messages={messages.filter(
          (message) => message.channel.id === channel.id,
        )}
      />
    );
  };

  return (
    <section aria-label={fleet.name} className="mt-2 flex flex-col gap-0.5">
      <div className="flex items-center gap-2 pr-2">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => {
            setOpen(!open);
          }}
          className={cn(listRowClass, "min-w-0 flex-1")}
        >
          <Icon
            name="chevronDown"
            className={cn("shrink-0", !open && "-rotate-90")}
          />
          <span className="min-w-0 flex-1 truncate font-semibold text-strong">
            {fleet.name}
          </span>
        </button>
        <FleetConnection fleet={fleet} />
      </div>
      {open ? (
        <ul className="flex flex-col gap-0.5">
          {row(fleet.starbase)}
          {row(fleet.command)}
        </ul>
      ) : null}
      {open && fleet.ships.length > 0 ? (
        <>
          <p className={cn(listCaptionClass, "px-4 pt-3 pb-1")}>Ships</p>
          <ul aria-label="Ships" className="flex flex-col gap-0.5">
            {fleet.ships.map((ship) => row(ship))}
          </ul>
        </>
      ) : null}
    </section>
  );
}
