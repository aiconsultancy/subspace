import type { fleets, ships, users } from "../../schema";
import { dateTime } from "../../validation";

export type FleetRow = typeof fleets.$inferSelect;
export type FleetSummary = Omit<FleetRow, "legacyRearAdmiralName" | "legacyCaptainNames">;
export type ShipRow = typeof ships.$inferSelect;
export type AgentRow = Pick<
  typeof users.$inferSelect,
  | "id"
  | "displayName"
  | "agentFleetId"
  | "agentShipId"
  | "agentShip"
  | "agentRank"
  | "agentIrcNick"
  | "active"
>;

/** One fleet with its ships and agents, before DTO mapping. */
export type FleetRead = {
  readonly fleet: FleetSummary;
  readonly ships: readonly ShipRow[];
  readonly agents: readonly AgentRow[];
};

/** One page of fleet reads and its following cursor, before DTO mapping. */
export type FleetReadPage = {
  readonly reads: readonly FleetRead[];
  readonly nextCursor: string | null;
};

const ranks = { rearAdmiral: 0, captain: 1, crew: 2 };
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const byName = (a: { name: string }, b: { name: string }) =>
  compare(a.name.toUpperCase(), b.name.toUpperCase());
const byShip = (a: ShipRow, b: ShipRow) => byName(a, b) || compare(a.id, b.id);

export const shipDto = ({
  id,
  fleetId,
  name,
  channel,
  createdAt,
  updatedAt,
  version,
}: ShipRow) => ({
  id,
  fleetId,
  name,
  channel,
  createdAt: dateTime(createdAt),
  updatedAt: dateTime(updatedAt),
  version,
});

export const shipDtos = (rows: readonly ShipRow[]) => [...rows].sort(byShip).map(shipDto);

/** The shared domain mapper: roster ordering, DTO fields and ship order from one backend read. */
export function fleetReadDto({ fleet: row, ships: shipRows, agents }: FleetRead) {
  const sortedShips = [...shipRows].sort(byShip);
  const shipsById = new Map(sortedShips.map((ship) => [ship.id, ship]));
  const roster = agents.flatMap((agent) =>
    agent.agentRank
      ? [
          {
            userId: agent.id,
            name: agent.displayName,
            rank: agent.agentRank,
            shipId: agent.agentShipId,
            ship:
              (agent.agentShipId ? shipsById.get(agent.agentShipId)?.name : undefined) ??
              agent.agentShip,
            ircNick: agent.agentIrcNick,
            shipChannel:
              (agent.agentShipId ? shipsById.get(agent.agentShipId)?.channel : null) ?? null,
            available: agent.active,
          },
        ]
      : [],
  );
  roster.sort(
    (a, b) => ranks[a.rank] - ranks[b.rank] || byName(a, b) || compare(a.userId, b.userId),
  );
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    ircHost: row.ircHost,
    ircPort: row.ircPort,
    ircTls: row.ircTls,
    ircWebsocketUrl: row.ircWebsocketUrl,
    vmHost: row.vmHost,
    starbaseChannel: row.starbaseChannel,
    commandChannel: row.commandChannel,
    fleetApiUrl: row.fleetApiUrl,
    agentsViewUrl: row.agentsViewUrl,
    rearAdmiralName: roster.find(({ rank }) => rank === "rearAdmiral")?.name ?? null,
    captainNames: roster.filter(({ rank }) => rank === "captain").map(({ name }) => name),
    irc: {
      host: row.ircHost,
      port: row.ircPort,
      tls: row.ircTls,
      websocketUrl: row.ircWebsocketUrl,
    },
    createdAt: dateTime(row.createdAt),
    updatedAt: dateTime(row.updatedAt),
    version: row.version,
    agents: roster,
    ships: sortedShips.map(({ id, name, channel }) => ({ id, name, channel })),
  };
}

export function fleetReadDtos(reads: readonly FleetRead[]) {
  return new Map(reads.map((read) => [read.fleet.id, fleetReadDto(read)]));
}
