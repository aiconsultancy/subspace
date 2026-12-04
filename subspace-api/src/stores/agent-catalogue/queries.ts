import { and, eq, isNotNull, ne, or, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type * as postgres from "../../schema";
import type * as sqlite from "../../db/sqlite-schema";
import type { NameClaim } from "./contract";

/** One claimant read, with registration names and ASCII names compared by their native rules. */
export function agentClaimantsQuery(
  { users, fleets }: Pick<typeof postgres | typeof sqlite, "users" | "fleets">,
  nameKey: (column: SQLWrapper) => SQL,
  registrationName: SQL,
  organisationId: string,
  claim: NameClaim,
) {
  const nameAs = (column: SQLWrapper, key: string) => eq(nameKey(column), key);
  return sql`
    select ${users.displayName} as "displayName", ${users.agentRank} as "agentRank",
      ${users.active} as "active", ${users.subject} as "subject",
      ${users.agentIrcNick} as "agentIrcNick", ${users.username} as "username",
      coalesce(${fleets.slug}, ${users.agentFleet}) as "fleet"
    from ${users} left join ${fleets} on ${eq(fleets.id, users.agentFleetId)}
    where ${and(
      eq(users.organisationId, organisationId),
      claim.excludeId ? ne(users.id, claim.excludeId) : undefined,
      or(
        eq(users.subject, claim.subject),
        and(isNotNull(users.agentRank), registrationName),
        claim.nickKey === null
          ? undefined
          : or(nameAs(users.agentIrcNick, claim.nickKey), nameAs(users.username, claim.nickKey)),
        claim.newName
          ? or(nameAs(users.agentIrcNick, claim.nameKey), nameAs(users.username, claim.nameKey))
          : undefined,
        claim.newNick && claim.nickKey !== null
          ? and(isNotNull(users.agentRank), nameAs(users.displayName, claim.nickKey))
          : undefined,
      ),
    )}
    limit 8
  `;
}
