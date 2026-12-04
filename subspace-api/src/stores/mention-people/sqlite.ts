import { and, eq, inArray } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import { fleets, ships, users } from "../../db/sqlite-schema";
import * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import { withAgentPlacement } from "../member-lookup/lookup";
import { memberQueries } from "../sign-in-queries";

const query = memberQueries(sqlite);

export function mentionPeopleSqlite(
  db: Pick<SqliteDatabase, "select">,
  organisationId: string,
  ids: readonly string[],
) {
  return Effect.gen(function* () {
    const people: Member[] = [];
    // Issue snapshots can ask for more users than a single SQLite query can bind.
    const uniqueIds = [...new Set(ids)];
    const batchSize = 400;
    for (let start = 0; start < uniqueIds.length; start += batchSize) {
      const rows = yield* db
        .select(query.fields)
        .from(users)
        .leftJoin(fleets, query.fleetJoin)
        .leftJoin(ships, query.shipJoin)
        .where(
          and(
            eq(users.organisationId, organisationId),
            inArray(users.id, uniqueIds.slice(start, start + batchSize)),
          ),
        );
      for (const row of rows) {
        people.push(withAgentPlacement(row));
      }
    }
    return people;
  });
}
