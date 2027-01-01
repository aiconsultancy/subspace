import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import { sqliteReferenceIds } from "../../db/reference-ids";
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
  return ids.length
    ? Effect.map(
        db
          .select(query.fields)
          .from(users)
          .leftJoin(fleets, query.fleetJoin)
          .leftJoin(ships, query.shipJoin)
          .where(and(eq(users.organisationId, organisationId), sqliteReferenceIds(users.id, ids)))
          .orderBy(users.id),
        (rows) => rows.map(withAgentPlacement),
      )
    : Effect.succeed([] as Member[]);
}
