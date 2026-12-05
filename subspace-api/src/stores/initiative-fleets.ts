import { sql } from "drizzle-orm";
import { directFleetIds } from "../initiative-access";

export type FleetLink = { initiativeId: string; fleetId: string };

export function fleetLinks(organisationId: string, initiativeId?: string) {
  return sql`select initiative_id as "initiativeId", fleet_id as "fleetId" from initiative_fleets
    where organisation_id = ${organisationId.toLowerCase()}
    ${initiativeId ? sql`and initiative_id = ${initiativeId.toLowerCase()}` : sql.empty()}
    order by fleet_id`;
}

export function withFleetLinks<T extends { id: string; fleetId: string | null }>(
  rows: readonly T[],
  links: readonly FleetLink[],
) {
  const byInitiative = Map.groupBy(links, (link) => link.initiativeId);
  return rows.map((row) => ({
    ...row,
    fleetIds: directFleetIds({
      fleetId: row.fleetId,
      fleetIds: byInitiative.get(row.id)?.map((link) => link.fleetId) ?? [],
    }),
  }));
}
