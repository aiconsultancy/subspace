import { desc } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import { lockInitiativeFleetsWith } from "../fleet-ownership/policy";
import { fleetOwnershipSqlite } from "../fleet-ownership/sqlite";
import { sqliteInitiativeAuthorisation } from "../initiative-access/sqlite";
import type { DailyUpdateStore } from "./contract";
import { decodeEvidence } from "./evidence";
import { dailyQueries, evidenceQueries } from "./query";

type Tx = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];
const query = dailyQueries(sqlite);

/** Reads and writes use the caller's snapshot or BEGIN IMMEDIATE transaction, never a new one. */
export function dailyUpdatesSqlite(db: Tx): DailyUpdateStore {
  return {
    lock: () => Effect.void,
    policy: (member) => sqliteInitiativeAuthorisation(db).load(member),
    registered: (member, fleet) =>
      db
        .select({ id: sqlite.users.id })
        .from(sqlite.users)
        .where(query.registered(member.organisationId, member.id, fleet))
        .pipe(Effect.map((rows) => rows.length > 0)),
    fleets: (org, id) => lockInitiativeFleetsWith(fleetOwnershipSqlite(db), org, id),
    list: (member, id, filters) =>
      db
        .select()
        .from(sqlite.initiativeDailyUpdates)
        .where(query.list(member.organisationId, id, filters))
        .orderBy(desc(sqlite.initiativeDailyUpdates.reportDate))
        .limit((filters.limit ?? 20) + 1),
    previous: (member, id, date) =>
      db
        .select()
        .from(sqlite.initiativeDailyUpdates)
        .where(query.previous(member.organisationId, id, date))
        .pipe(Effect.map(([row]) => row)),
    names: (member, ids) =>
      db
        .select({ id: sqlite.initiatives.id, name: sqlite.initiatives.name })
        .from(sqlite.initiatives)
        .where(query.names(member.organisationId, ids)),
    evidence: (member, id, from, through) =>
      Effect.gen(function* () {
        // Raw SQL has no column UUID/timestamp codecs.
        const queries = evidenceQueries(
          member.organisationId.toLowerCase(),
          id.toLowerCase(),
          from.getTime(),
          through.getTime(),
          1,
        );
        return yield* decodeEvidence(
          yield* db.all(queries.issues),
          yield* db.all(queries.decisions),
          yield* db.all(queries.pullRequests),
        );
      }),
    insert: (member, id, date, body) =>
      db
        .insert(sqlite.initiativeDailyUpdates)
        .values({
          organisationId: member.organisationId,
          initiativeId: id,
          reportDate: date,
          authorId: member.id,
          body,
        })
        .returning()
        .pipe(Effect.map(([row]) => row)),
  };
}
