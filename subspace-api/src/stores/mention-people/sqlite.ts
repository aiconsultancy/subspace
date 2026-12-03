import { and, eq, inArray } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import { fleets, ships, users } from "../../db/sqlite-schema";
import type { Member } from "../../identity";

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
        .select({ member: users, fleet: fleets.slug, ship: ships.name })
        .from(users)
        .leftJoin(fleets, eq(users.agentFleetId, fleets.id))
        .leftJoin(ships, eq(users.agentShipId, ships.id))
        .where(
          and(
            eq(users.organisationId, organisationId),
            inArray(users.id, uniqueIds.slice(start, start + batchSize)),
          ),
        );
      for (const { member, fleet, ship } of rows) {
        people.push({
          ...member,
          agentFleet: fleet ?? member.agentFleet,
          agentShip: ship ?? member.agentShip,
        });
      }
    }
    return people;
  });
}
