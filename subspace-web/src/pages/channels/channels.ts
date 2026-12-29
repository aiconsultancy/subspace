import { shownFleets } from "@/integrations/fleets/shown-fleets.ts";

import type { FleetStatuses } from "@/integrations/channels/queries.ts";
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
  /** Stargate registration candidates for the ship's captain. */
  readonly captainIds?: readonly string[] | undefined;
  /** Undefined while it is not known, and always for command, which has none. */
  readonly status: ChannelStatus | undefined;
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
  /** The read that gave its channels their status; undefined before the first. */
  readonly statuses: FleetStatuses | undefined;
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

/** The status of Starbase, or of the ship with this ID. */
const statusOf = (statuses: FleetStatuses | undefined, id: string | null) =>
  statuses?.items?.find(({ shipId }) => shipId === id);

const captainId = /^[a-z][a-z0-9-]{0,19}$/u;

/** The installer records legacy IDs in #<fleet-slug>-<captain-id>. */
function captainIds(fleet: Fleet, channel: string | null, nick: string) {
  const prefix = `#${fleet.slug}-`;
  const id = channel?.startsWith(prefix) ? channel.slice(prefix.length) : "";

  if (!captainId.test(id)) return [nick];

  // A plain captain ID can also start with the fleet slug.
  if (channel !== `#${nick}` || !captainId.test(nick)) return [id];

  const otherPlainCaptain = fleet.ships.some(
    (ship) =>
      ship.channel === `#${id}` &&
      officerOf(fleet, "captain", ship.id)?.ircNick === id,
  );

  return otherPlainCaptain ? [nick] : [id, nick];
}

function shipChannel(
  fleet: Fleet,
  ship: Fleet["ships"][number],
  statuses: FleetStatuses | undefined,
): Channel {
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
    captainIds: nick ? captainIds(fleet, ship.channel, nick) : undefined,
    status: statusOf(statuses, ship.id),
  };
}

/** False for a ship without one, which goes by its own name. */
export const isIrcChannel = ({ name }: Channel) => name.startsWith("#");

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
    channels: channels.flatMap((channel) =>
      isIrcChannel(channel) ? [channel.name] : [],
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

/** A fleet as the pages show it, with its statuses once they are read. */
export function fleetChannels(
  fleet: Fleet,
  canMessage: boolean,
  statuses?: FleetStatuses,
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
    status: statusOf(statuses, null),
  };

  const command: Channel = {
    id: "command",
    kind: "command",
    shipId: null,
    name: fleet.commandChannel ?? `#${fleet.slug}-command`,
    label: "command",
    officer,
    officerNick,
    status: undefined,
  };

  const ships = fleet.ships.map((ship) => shipChannel(fleet, ship, statuses));

  return {
    id: fleet.id,
    name: fleet.name,
    starbase,
    command,
    ships,
    officers: officersOf(fleet),
    canMessage,
    chat: chatOf(fleet, channelsOf({ starbase, command, ships })),
    statuses,
  };
}

/** Every channel of a fleet, in the order of the list. */
export const channelsOf = ({
  starbase,
  command,
  ships,
}: Pick<FleetChannels, "command" | "ships" | "starbase">) => [
  starbase,
  command,
  ...ships,
];

/** The fleets of `directory` that are set up and that the person operates, as the pages show them. */
export const operatedChannels = (
  directory: readonly Fleet[],
  operated: readonly Pick<FleetChannels, "canMessage" | "id">[],
  statuses: ReadonlyMap<string, FleetStatuses>,
) =>
  shownFleets(directory).flatMap((fleet) => {
    const own = operated.find(({ id }) => id === fleet.id);

    return own === undefined
      ? []
      : [fleetChannels(fleet, own.canMessage, statuses.get(fleet.id))];
  });

/** The rank of the officer who writes a channel's status. */
export function officerRank(channel: Channel) {
  return channel.kind === "ship" ? "Captain" : "Rear admiral";
}

/**
 * The channel that shows a request: its ship's, or Starbase when the ship's
 * status is off or leaves the request out.
 */
export function requestChannel(
  { ships, starbase }: FleetChannels,
  request: ChannelRequest,
) {
  const ship = ships.find(({ shipId }) => shipId === request.shipId);

  return ship?.status?.enabled === true &&
    ship.status.actions.some(({ id }) => id === request.id)
    ? ship
    : starbase;
}
