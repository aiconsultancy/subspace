import { sql, type SQL } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import type { AgentRow, FleetRow, ShipRow } from "./reads";

type ReadRows = <Row extends Record<string, unknown>>(
  statement: SQL,
) => Effect.Effect<readonly Row[], EffectDrizzleQueryError>;

export const postgresRows =
  (db: Pick<EffectPgDatabase, "execute">): ReadRows =>
  (statement) =>
    db.execute(statement, "objects");
export const sqliteRows =
  (db: Pick<SqliteDatabase, "all">): ReadRows =>
  (statement) =>
    db.all(statement);

const boundIds = (ids: readonly string[]) =>
  sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  );

const shipsFor = (read: ReadRows, org: string, ids: readonly string[]) =>
  Effect.map(
    read<
      Omit<ShipRow, "createdAt" | "updatedAt"> & {
        createdAt: string | number | Date;
        updatedAt: string | number | Date;
      }
    >(sql`
      select id, organisation_id as "organisationId", fleet_id as "fleetId", name, channel,
        version, created_at as "createdAt", updated_at as "updatedAt"
      from ships where organisation_id = ${org} and fleet_id in (${boundIds(ids)})`),
    (rows) =>
      rows.map((row) => ({
        ...row,
        createdAt: new Date(row.createdAt),
        updatedAt: new Date(row.updatedAt),
      })),
  );

export function loadFleetReads(read: ReadRows, org: string, fleets: readonly FleetRow[]) {
  return Effect.gen(function* () {
    if (!fleets.length) return [];
    const organisationId = org.toLowerCase();
    const ids = fleets.map(({ id }) => id);
    const ships = yield* shipsFor(read, organisationId, ids);
    const agents = yield* read<Omit<AgentRow, "active"> & { active: boolean | number }>(sql`
      select id, display_name as "displayName", agent_rank as "agentRank",
        agent_fleet_id as "agentFleetId", agent_ship_id as "agentShipId",
        agent_ship as "agentShip", agent_irc_nick as "agentIrcNick", active
      from users where organisation_id = ${organisationId} and agent_fleet_id in (${boundIds(ids)})`);
    const shipsByFleet = Map.groupBy(ships, ({ fleetId }) => fleetId);
    const agentsByFleet = Map.groupBy(agents, ({ agentFleetId }) => agentFleetId);
    return fleets.map((fleet) => ({
      fleet,
      ships: shipsByFleet.get(fleet.id) ?? [],
      agents: (agentsByFleet.get(fleet.id) ?? []).map((agent) => ({
        ...agent,
        active: Boolean(agent.active),
      })),
    }));
  });
}

export function readFleetShips(read: ReadRows, org: string, fleetId: string) {
  return Effect.gen(function* () {
    const organisationId = org.toLowerCase();
    const id = fleetId.toLowerCase();
    const [fleet] = yield* read<{ id: string }>(sql`
      select id from fleets where organisation_id = ${organisationId} and id = ${id}`);
    return fleet ? yield* shipsFor(read, organisationId, [fleet.id]) : null;
  });
}
