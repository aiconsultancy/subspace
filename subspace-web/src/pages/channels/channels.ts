import type {
  ChannelRequest,
  ChannelStatus,
} from "@/integrations/channels/types.ts";
import type { ChatFleet } from "@/integrations/chat/fleet-chats.ts";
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
  /** The nick by which messages address that officer. */
  readonly officerNick: string | null;
}

export type Rank = "Captain" | "Crew" | "Rear admiral";

/** One of a fleet's agents, as the fleet's record has it. */
export interface Officer {
  readonly nick: string;
  readonly name: string;
  readonly rank: Rank;
  /** False once it left the fleet, while its messages stay. */
  readonly available: boolean;
}

export interface FleetChannels {
  readonly id: string;
  readonly name: string;
  readonly starbase: Channel;
  readonly command: Channel;
  readonly ships: readonly Channel[];
  readonly officers: readonly Officer[];
  /** Whether the officers take messages from the person. */
  readonly canMessage: boolean;
  /** Its IRC server and channels; null when no browser can reach it. */
  readonly chat: ChatFleet | null;
}

/** The acting officer of a rank. One who left stays in the fleet's record. */
function officerOf(
  { agents }: Fleet,
  rank: "captain" | "rearAdmiral",
  shipId: string | null = null,
) {
  return agents.find(
    (agent) =>
      agent.available && agent.rank === rank && agent.shipId === shipId,
  );
}

function shipChannel(fleet: Fleet, ship: Fleet["ships"][number]): Channel {
  const captain = officerOf(fleet, "captain", ship.id);
  const nick = captain?.ircNick;

  return {
    id: ship.id,
    kind: "ship",
    shipId: ship.id,
    name: ship.channel ?? (nick ? `#${nick}` : ship.name),
    label: ship.name,
    officer: captain?.name ?? null,
    officerNick: nick ?? null,
  };
}

function chatOf(
  { id, irc }: Fleet,
  channels: readonly Channel[],
): ChatFleet | null {
  const { host, port, websocketUrl: address } = irc;

  if (host === null || port === null || address === null) return null;

  return {
    id,
    address,
    host,
    port,
    // A ship without a channel goes by its name, which is no channel.
    channels: channels.flatMap(({ name }) =>
      name.startsWith("#") ? [name] : [],
    ),
  };
}

const ranks: Readonly<Record<Fleet["agents"][number]["rank"], Rank>> = {
  rearAdmiral: "Rear admiral",
  captain: "Captain",
  crew: "Crew",
};

/** The agents who have a nick, the rear admiral first. */
function officersOf({ agents }: Fleet): Officer[] {
  const order = Object.values(ranks);

  return agents
    .flatMap(({ available, ircNick, name, rank }): Officer[] =>
      ircNick === null
        ? []
        : [{ nick: ircNick, name, rank: ranks[rank], available }],
    )
    .toSorted(
      (left, right) => order.indexOf(left.rank) - order.indexOf(right.rank),
    );
}

export function fleetChannels(
  fleet: Fleet,
  canMessage: boolean,
): FleetChannels {
  const rearAdmiral = officerOf(fleet, "rearAdmiral");
  const officer = rearAdmiral?.name ?? null;
  const officerNick = rearAdmiral?.ircNick ?? null;

  const starbase: Channel = {
    id: "starbase",
    kind: "starbase",
    shipId: null,
    name: fleet.starbaseChannel ?? `#${fleet.slug}-starbase`,
    label: "starbase",
    officer,
    officerNick,
  };

  const command: Channel = {
    id: "command",
    kind: "command",
    shipId: null,
    name: fleet.commandChannel ?? `#${fleet.slug}-command`,
    label: "command",
    officer,
    officerNick,
  };

  const ships = fleet.ships.map((ship) => shipChannel(fleet, ship));

  return {
    id: fleet.id,
    name: fleet.name,
    starbase,
    command,
    ships,
    officers: officersOf(fleet),
    canMessage,
    chat: chatOf(fleet, [starbase, command, ...ships]),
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
