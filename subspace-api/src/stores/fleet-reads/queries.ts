import { and, eq, inArray } from "drizzle-orm";
import type * as postgres from "../../schema";
import type * as sqlite from "../../db/sqlite-schema";
import type { AgentRow, FleetRow, ShipRow } from "./reads";

type Schema = Pick<typeof postgres | typeof sqlite, "ships" | "users">;

export function fleetRosterQuery({ ships, users }: Schema, organisationId: string, ids: string[]) {
  return {
    ships: and(eq(ships.organisationId, organisationId), inArray(ships.fleetId, ids)),
    agents: and(eq(users.organisationId, organisationId), inArray(users.agentFleetId, ids)),
  };
}

export function fleetRosters(rows: readonly FleetRow[], ships: ShipRow[], agents: AgentRow[]) {
  const shipsByFleet = Map.groupBy(ships, ({ fleetId }) => fleetId);
  const agentsByFleet = Map.groupBy(agents, ({ agentFleetId }) => agentFleetId);
  return rows.map((fleet) => ({
    fleet,
    ships: shipsByFleet.get(fleet.id) ?? [],
    agents: agentsByFleet.get(fleet.id) ?? [],
  }));
}
