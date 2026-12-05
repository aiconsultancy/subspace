import { desc } from "drizzle-orm";
import { Effect } from "effect";
import type { Database } from "../../db";
import { loadInitiativePolicy } from "../../initiative-policy";
import { lockInitiativeWrites } from "../../organisation-lock";
import * as pg from "../../schema";
import { lockInitiativeFleetsWith } from "../fleet-ownership/policy";
import { fleetOwnershipPostgres } from "../fleet-ownership/postgres";
import type { DailyUpdateStore } from "./contract";
import { decodeEvidence } from "./evidence";
import { dailyQueries, evidenceQueries } from "./query";

type Db = (typeof Database)["Service"];
const query = dailyQueries(pg);
export function dailyUpdatesPostgres(db: Db): DailyUpdateStore {
  return {
    lock: (org) => lockInitiativeWrites(db, org),
    policy: (member) => loadInitiativePolicy(db, member),
    registered: (member, fleet) =>
      db
        .select({ id: pg.users.id })
        .from(pg.users)
        .where(query.registered(member.organisationId, member.id, fleet))
        .pipe(Effect.map((rows) => rows.length > 0)),
    fleets: (org, id) => lockInitiativeFleetsWith(fleetOwnershipPostgres(db), org, id),
    list: (member, id, filters) =>
      db
        .select()
        .from(pg.initiativeDailyUpdates)
        .where(query.list(member.organisationId, id, filters))
        .orderBy(desc(pg.initiativeDailyUpdates.reportDate))
        .limit((filters.limit ?? 20) + 1),
    previous: (member, id, date) =>
      db
        .select()
        .from(pg.initiativeDailyUpdates)
        .where(query.previous(member.organisationId, id, date))
        .pipe(Effect.map(([row]) => row)),
    names: (member, ids) =>
      db
        .select({ id: pg.initiatives.id, name: pg.initiatives.name })
        .from(pg.initiatives)
        .where(query.names(member.organisationId, ids)),
    evidence: (member, id, from, through) =>
      Effect.gen(function* () {
        const queries = evidenceQueries(
          member.organisationId,
          id,
          from.toISOString(),
          through.toISOString(),
          true,
        );
        return yield* decodeEvidence(
          yield* db.execute(queries.issues, "objects"),
          yield* db.execute(queries.decisions, "objects"),
          yield* db.execute(queries.pullRequests, "objects"),
        );
      }),
    insert: (member, id, date, body) =>
      db
        .insert(pg.initiativeDailyUpdates)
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
