import { and, eq, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { fleets, memberIdentities, organisations, ships, users } from "../../schema";
import * as schema from "../../schema";
import { activityJoin, memberQueries } from "../sign-in-queries";
import {
  type LinkableAccount,
  type MatchedMember,
  reservedSubjectPrefixes,
  resolveSignedInMember,
  type SignInAccount,
} from "./lookup";

const query = memberQueries(schema);

/** The stored row, including inactive members and reserved subjects, in the caller's transaction. */
export const findMemberBySubjectPostgres = (
  db: EffectPgDatabase,
  organisationId: string,
  subject: string,
) =>
  db
    .select()
    .from(users)
    .where(and(eq(users.organisationId, organisationId), eq(users.subject, subject)))
    .pipe(Effect.map(([row]) => row));

const registeredPostgres = (db: EffectPgDatabase, account: SignInAccount) =>
  db
    .select({ ...query.fields, activityAt: schema.memberActivity.lastActiveAt })
    .from(users)
    .leftJoin(schema.memberActivity, activityJoin(schema))
    .leftJoin(fleets, query.fleetJoin)
    .leftJoin(ships, query.shipJoin)
    .innerJoin(organisations, query.organisationJoin)
    .where(
      query.registered(
        account,
        reservedSubjectPrefixes.map((prefix) => sql`not starts_with(${users.subject}, ${prefix})`),
      ),
    )
    .pipe(Effect.map(([row]) => row satisfies MatchedMember | undefined));

const linkedPostgres = (db: EffectPgDatabase, account: LinkableAccount) =>
  db
    .select({ ...query.fields, activityAt: schema.memberActivity.lastActiveAt })
    .from(memberIdentities)
    .innerJoin(users, query.identityJoin)
    .leftJoin(schema.memberActivity, activityJoin(schema))
    .leftJoin(fleets, query.fleetJoin)
    .leftJoin(ships, query.shipJoin)
    .where(query.linked(account))
    .pipe(Effect.map(([row]) => row satisfies MatchedMember | undefined));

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
