import { sql, type SQL } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Context, Effect, Layer } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import { SelectedDatabase } from "../../db/selected";
import { sqliteReadSnapshot } from "../../db/sqlite";
import { fleets as sqliteFleets } from "../../db/sqlite-schema";
import type { SqliteDatabase } from "../../db/sqlite";
import {
  cursorTime,
  cursorTimeFromDate,
  encodeCursor,
  readCursor,
  type CursorPosition,
} from "../../paging";
import { fleets as postgresFleets } from "../../schema";
import { fleetReferenceQuery } from "../fleet-lookup/query";
import type { AgentRow, FleetReadPage, FleetSummary, ShipRow } from "./reads";

export type ReadRows = <Row extends Record<string, unknown>>(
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

type Snapshot = <A, E>(
  read: (rows: ReadRows) => Effect.Effect<A, E>,
) => Effect.Effect<A, E | SqlError>;

type StoredDate = string | number | Date;
type Dated<T> = Omit<T, "createdAt" | "updatedAt"> & {
  createdAt: StoredDate;
  updatedAt: StoredDate;
};
type StoredFleet = Dated<Omit<FleetSummary, "ircTls">> & { ircTls: boolean | number | null };
const dated = <T extends { createdAt: StoredDate; updatedAt: StoredDate }>(row: T) => ({
  ...row,
  createdAt: new Date(row.createdAt),
  updatedAt: new Date(row.updatedAt),
});
const decodeFleet = (row: StoredFleet): FleetSummary => ({
  ...dated(row),
  ircTls: row.ircTls === null ? null : Boolean(row.ircTls),
});

const fleetColumns = sql`
  id, organisation_id as "organisationId", slug, name,
  irc_host as "ircHost", irc_port as "ircPort", irc_tls as "ircTls",
  irc_websocket_url as "ircWebsocketUrl", vm_host as "vmHost",
  starbase_channel as "starbaseChannel", command_channel as "commandChannel",
  fleet_api_url as "fleetApiUrl", agents_view_url as "agentsViewUrl", version,
  created_at as "createdAt", updated_at as "updatedAt"`;

const boundIds = (ids: readonly string[]) =>
  sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  );

const shipsFor = (read: ReadRows, org: string, ids: readonly string[]) =>
  Effect.map(
    read<Dated<ShipRow>>(sql`
      select id, organisation_id as "organisationId", fleet_id as "fleetId", name, channel,
        version, created_at as "createdAt", updated_at as "updatedAt"
      from ships where organisation_id = ${org} and fleet_id in (${boundIds(ids)})`),
    (rows) => rows.map(dated),
  );

export function loadFleetReads(read: ReadRows, org: string, fleets: readonly FleetSummary[]) {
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

function fleetReadStore(
  snapshot: Snapshot,
  // PostgreSQL's single reads have no encompassing transaction; SQLite uses its read snapshot.
  singleRead: Snapshot,
  fleets: Parameters<typeof fleetReferenceQuery>[0],
  timeKey: SQL,
  seek: (anchor: CursorPosition) => SQL,
) {
  return {
    page: (organisationId: string, limit: number, cursor?: string) =>
      snapshot((read) =>
        Effect.gen(function* () {
          const org = organisationId.toLowerCase();
          const anchor = yield* readCursor(cursor);
          const rows = yield* read<StoredFleet & { cursorTime: string | number }>(sql`
            select ${fleetColumns}, ${timeKey} as "cursorTime" from fleets
            where organisation_id = ${org} ${anchor ? sql`and ${seek(anchor)}` : sql.empty()}
            order by created_at desc, id desc limit ${limit + 1}`);
          const selected = rows.slice(0, limit);
          const reads = yield* loadFleetReads(read, org, selected.map(decodeFleet));
          const last = selected.at(-1);
          const nextCursor =
            last && rows.length > limit
              ? encodeCursor(
                  typeof last.cursorTime === "number"
                    ? cursorTimeFromDate(new Date(last.cursorTime))
                    : last.cursorTime,
                  last.id,
                )
              : null;
          return { reads, nextCursor } satisfies FleetReadPage;
        }),
      ),
    find: (organisationId: string, reference: string) =>
      snapshot((read) =>
        Effect.gen(function* () {
          const org = organisationId.toLowerCase();
          const { scope, order } = fleetReferenceQuery(fleets, org, reference);
          const [fleet] = yield* read<StoredFleet>(sql`
            select ${fleetColumns} from fleets where ${scope} order by ${order} limit 1`);
          if (!fleet) return null;
          const [result] = yield* loadFleetReads(read, org, [decodeFleet(fleet)]);
          return result ?? null;
        }),
      ),
    ships: (org: string, fleetId: string) =>
      singleRead((read) => readFleetShips(read, org, fleetId)),
    /** The IRC WebSocket addresses of the deployment's fleets, in every organisation. */
    websocketUrls: singleRead((read) =>
      Effect.map(
        read<{ url: string }>(sql`
          select distinct irc_websocket_url as url from fleets
          where irc_websocket_url is not null`),
        (rows) => rows.map(({ url }) => url),
      ),
    ),
  };
}

export class FleetReads extends Context.Service<FleetReads, ReturnType<typeof fleetReadStore>>()(
  "subspace/FleetReads",
) {}

export const fleetReadsLayer = Layer.effect(
  FleetReads,
  Effect.map(SelectedDatabase, (selected) => {
    if (selected.backend === "postgres") {
      const db = selected.db;
      return fleetReadStore(
        (work) =>
          db.transaction((tx) => work(postgresRows(tx)), {
            isolationLevel: "repeatable read",
            accessMode: "read only",
          }),
        (work) => work(postgresRows(db)),
        postgresFleets,
        cursorTime(sql`created_at`),
        (anchor) => sql`(created_at, id) < (${anchor.time}::timestamptz, ${anchor.id}::uuid)`,
      );
    }
    const snapshot: Snapshot = (work) =>
      sqliteReadSnapshot(selected.db.transaction((tx) => work(sqliteRows(tx))));
    return fleetReadStore(
      snapshot,
      snapshot,
      sqliteFleets,
      sql`created_at`,
      (anchor) => sql`(created_at, id) < (${anchor.timeMs}, ${anchor.id.toLowerCase()})`,
    );
  }),
);
