import { and, eq, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { fleets, memberIdentities, organisations, ships, users } from "../../schema";
import {
  type LinkableAccount,
  type MatchedMember,
  reservedSubjectPrefixes,
  resolveSignedInMember,
  type SignInAccount,
} from "./lookup";

const registeredPostgres = (db: EffectPgDatabase, account: SignInAccount) =>
  Effect.gen(function* () {
    const [row] = yield* db
      .select({ member: users, fleet: fleets.slug, ship: ships.name })
      .from(users)
      .leftJoin(fleets, eq(fleets.id, users.agentFleetId))
      .leftJoin(ships, eq(ships.id, users.agentShipId))
      .innerJoin(organisations, eq(users.organisationId, organisations.id))
      .where(
        and(
          eq(users.subject, account.subject),
          ...reservedSubjectPrefixes.map(
            (prefix) => sql`not starts_with(${users.subject}, ${prefix})`,
          ),
          eq(organisations.provider, account.provider),
          eq(organisations.externalId, account.externalOrganisation),
        ),
      );
    return row satisfies MatchedMember | undefined;
  });

const linkedPostgres = (db: EffectPgDatabase, account: LinkableAccount) =>
  Effect.gen(function* () {
    const [row] = yield* db
      .select({ member: users, fleet: fleets.slug, ship: ships.name })
      .from(memberIdentities)
      .innerJoin(
        users,
        and(
          eq(users.organisationId, memberIdentities.organisationId),
          eq(users.id, memberIdentities.userId),
        ),
      )
      .leftJoin(fleets, eq(fleets.id, users.agentFleetId))
      .leftJoin(ships, eq(ships.id, users.agentShipId))
      .where(
        and(
          eq(memberIdentities.provider, account.provider),
          eq(memberIdentities.externalOrganisation, account.externalOrganisation),
          eq(memberIdentities.subject, account.subject),
        ),
      );
    return row satisfies MatchedMember | undefined;
  });

/**
 * The member a provider account signs in as, registered or through a link. Reads run in `db`, so a
 * caller may pass its own transaction.
 */
export function findSignedInMemberPostgres(db: EffectPgDatabase, account: SignInAccount) {
  return resolveSignedInMember(
    account,
    () => registeredPostgres(db, account),
    (linkable) => linkedPostgres(db, linkable),
  );
}
