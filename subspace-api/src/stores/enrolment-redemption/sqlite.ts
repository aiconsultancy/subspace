import { and, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { type SqliteDatabase, sqliteReadSnapshot } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import { shipNameValues } from "../../db/sqlite-ship-name";
import { agentEditsSqlite } from "../agent-catalogue/sqlite";
import { credentialEditsSqlite } from "../credential-management/sqlite";
import type {
  EnrolmentCheckEdits,
  EnrolmentRedemptionEdits,
  EnrolmentRedemptionStore,
} from "./contract";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();

function enrolmentCheckEditsSqlite(tx: SqliteTransaction): EnrolmentCheckEdits {
  return {
    fleet: (organisationId, fleetId) =>
      tx
        .select()
        .from(sqlite.fleets)
        .where(
          and(
            eq(sqlite.fleets.organisationId, canonical(organisationId)),
            eq(sqlite.fleets.id, canonical(fleetId)),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    agents: agentEditsSqlite(tx),
  };
}

/**
 * The SQLite operations of an enrolment, in the caller's `BEGIN IMMEDIATE` transaction. That lock
 * is held for the whole enrolment, so the token, fleet and ship rows need no locks of their own.
 */
export function enrolmentRedemptionEditsSqlite(tx: SqliteTransaction): EnrolmentRedemptionEdits {
  return {
    ...enrolmentCheckEditsSqlite(tx),
    lockToken: (organisationId, tokenId) =>
      tx
        .select()
        .from(sqlite.enrolmentTokens)
        .where(
          and(
            eq(sqlite.enrolmentTokens.organisationId, canonical(organisationId)),
            eq(sqlite.enrolmentTokens.id, canonical(tokenId)),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    lockFleet: (organisationId, fleetId) =>
      tx
        .select()
        .from(sqlite.fleets)
        .where(
          and(
            eq(sqlite.fleets.organisationId, canonical(organisationId)),
            eq(sqlite.fleets.id, canonical(fleetId)),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    placeShip: (organisationId, fleetId, name) =>
      Effect.gen(function* () {
        const values = {
          ...shipNameValues({ name }),
          organisationId: canonical(organisationId),
          fleetId: canonical(fleetId),
        };
        yield* tx
          .insert(sqlite.ships)
          .values(values)
          .onConflictDoNothing({ target: [sqlite.ships.fleetId, sqlite.ships.nameKey] });
        const [ship] = yield* tx
          .select()
          .from(sqlite.ships)
          .where(
            and(eq(sqlite.ships.fleetId, values.fleetId), eq(sqlite.ships.nameKey, values.nameKey)),
          );
        return ship;
      }),
    credentials: credentialEditsSqlite(tx),
    useToken: (tokenId) =>
      tx
        .update(sqlite.enrolmentTokens)
        .set({ uses: sql`${sqlite.enrolmentTokens.uses} + 1` })
        .where(eq(sqlite.enrolmentTokens.id, canonical(tokenId)))
        .returning({ uses: sqlite.enrolmentTokens.uses })
        .pipe(Effect.map(([row]) => row!.uses)),
    audit: (rows) => Effect.asVoid(tx.insert(sqlite.auditLogs).values(rows)),
  };
}

export function enrolmentRedemptionStoreSqlite(db: SqliteDatabase): EnrolmentRedemptionStore {
  return {
    read: (work) => sqliteReadSnapshot(db.transaction((tx) => work(enrolmentCheckEditsSqlite(tx)))),
    transaction: (_organisationId, work) =>
      db.transaction((tx) => work(enrolmentRedemptionEditsSqlite(tx))),
  };
}
