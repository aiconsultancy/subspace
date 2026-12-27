import type {
  ChannelRequest,
  ChannelStatus,
} from "@/integrations/channels/types.ts";
import type { Fleet } from "@/integrations/fleets/types.ts";

/** One channel of a fleet, as the list and the channel's page show it. */
export interface Channel {
  /** Its part of the address: `starbase`, `command` or the ship's ID. */
  readonly id: string;
  readonly kind: "command" | "ship" | "starbase";
  /** The ship its status belongs to; null for Starbase and command. */
  readonly shipId: string | null;
  /** The channel's IRC name, such as `#example-beacon`. */
  readonly name: string;
  /** Its short name in the list. */
  readonly label: string;
  /** The officer who writes its status, when the fleet has one. */
  readonly officer: string | null;
}

export interface FleetChannels {
  readonly id: string;
  readonly name: string;
  readonly starbase: Channel;
  readonly command: Channel;
  readonly ships: readonly Channel[];
}

function shipChannel(fleet: Fleet, ship: Fleet["ships"][number]): Channel {
  const captain = fleet.agents.find(
    (agent) =>
      agent.available && agent.rank === "captain" && agent.shipId === ship.id,
  );

  const nick = captain?.ircNick;

  return {
    id: ship.id,
    kind: "ship",
    shipId: ship.id,
    name: ship.channel ?? (nick ? `#${nick}` : ship.name),
    label: ship.name,
    officer: captain?.name ?? null,
  };
}

/**
 * A fleet's channels from its directory entry. A channel the fleet does
 * not record goes by the installer's standard name, as in Subspace Desktop:
 * `#<slug>-starbase`, `#<slug>-command` and `#<the captain's nick>`.
 */
export function fleetChannels(fleet: Fleet): FleetChannels {
  return {
    id: fleet.id,
    name: fleet.name,
    starbase: {
      id: "starbase",
      kind: "starbase",
      shipId: null,
      name: fleet.starbaseChannel ?? `#${fleet.slug}-starbase`,
      label: "starbase",
      officer: fleet.rearAdmiralName,
    },
    command: {
      id: "command",
      kind: "command",
      shipId: null,
      name: fleet.commandChannel ?? `#${fleet.slug}-command`,
      label: "command",
      officer: fleet.rearAdmiralName,
    },
    ships: fleet.ships.map((ship) => shipChannel(fleet, ship)),
  };
}

/** The rank of the officer who writes a channel's status. */
export function officerRank(channel: Channel) {
  return channel.kind === "ship" ? "Captain" : "Rear admiral";
}

/** Whether a status is this channel's. A command channel has none. */
export function hasStatus(channel: Channel, status: ChannelStatus) {
  return channel.kind !== "command" && channel.shipId === status.shipId;
}

/**
 * The channel that shows a request: its ship's, or Starbase when the ship's
 * status is off or leaves the request out.
 */
export function requestChannel(
  fleet: FleetChannels,
  statuses: readonly ChannelStatus[],
  request: ChannelRequest,
) {
  const shown = statuses.some(
    ({ shipId, enabled, actions }) =>
      enabled &&
      shipId === request.shipId &&
      actions.some(({ id }) => id === request.id),
  );

  const ship = fleet.ships.find(({ shipId }) => shipId === request.shipId);

  return shown && ship !== undefined ? ship : fleet.starbase;
}
