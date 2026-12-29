import { and, asc, desc, eq, isNotNull, or, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { AgentListener } from "../../agent-listener";
import type { SqliteDatabase } from "../../db/sqlite";
import { fleets, organisations, serviceAgents, ships, users } from "../../db/sqlite-schema";
import { canonicalName } from "../../usernames";
import { withAgentPlacement } from "../member-lookup/lookup";

export function findAgentsSqlite(
  db: Pick<SqliteDatabase, "select">,
  listener: AgentListener,
  reference: string,
) {
  const key = canonicalName(reference);
  // This lookup uses PostgreSQL's C collation, independently of registration's locale mapping.
  return db
    .select({ member: users, fleet: fleets.slug, ship: ships.name })
    .from(users)
    .innerJoin(organisations, eq(users.organisationId, organisations.id))
    .leftJoin(fleets, eq(fleets.id, users.agentFleetId))
    .leftJoin(ships, eq(ships.id, users.agentShipId))
    .where(
      and(
        eq(organisations.provider, listener.provider),
        eq(organisations.externalId, listener.externalOrganisation),
        isNotNull(users.agentRank),
        // A service identity signs in with its own key only, never through the listener.
        sql`not exists (select 1 from ${serviceAgents} where ${serviceAgents.userId} = ${users.id})`,
        or(sql`lower(${users.displayName}) = ${key}`, sql`lower(${users.agentIrcNick}) = ${key}`),
      ),
    )
    .orderBy(desc(users.active), asc(users.id))
    .limit(3)
    .pipe(Effect.map((rows) => rows.map(withAgentPlacement)));
}
