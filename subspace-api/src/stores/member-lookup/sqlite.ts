import { and, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import {
  type LinkableAccount,
  type MatchedMember,
  reservedSubjectPrefixes,
  resolveSignedInMember,
  type SignInAccount,
} from "./lookup";

/** A database or one of its owning transactions; the lookup starts no transaction itself. */
type SqliteReader = Pick<SqliteDatabase, "select">;

/** SQLite has no `starts_with`, so the subject's leading characters must differ from the prefix. */
const notStartingWith = (prefix: string) =>
  sql`substr(${sqlite.users.subject}, 1, length(${prefix})) <> ${prefix}`;

const registeredSqlite = (db: SqliteReader, account: SignInAccount) =>
  Effect.gen(function* () {
    const [row] = yield* db
      .select({ member: sqlite.users, fleet: sqlite.fleets.slug, ship: sqlite.ships.name })
      .from(sqlite.users)
      .leftJoin(sqlite.fleets, eq(sqlite.fleets.id, sqlite.users.agentFleetId))
      .leftJoin(sqlite.ships, eq(sqlite.ships.id, sqlite.users.agentShipId))
      .innerJoin(sqlite.organisations, eq(sqlite.users.organisationId, sqlite.organisations.id))
      .where(
        and(
          eq(sqlite.users.subject, account.subject),
          ...reservedSubjectPrefixes.map(notStartingWith),
          eq(sqlite.organisations.provider, account.provider),
          eq(sqlite.organisations.externalId, account.externalOrganisation),
        ),
      );
    return row satisfies MatchedMember | undefined;
  });

const linkedSqlite = (db: SqliteReader, account: LinkableAccount) =>
  Effect.gen(function* () {
    const [row] = yield* db
      .select({ member: sqlite.users, fleet: sqlite.fleets.slug, ship: sqlite.ships.name })
      .from(sqlite.memberIdentities)
      .innerJoin(
        sqlite.users,
        and(
          eq(sqlite.users.organisationId, sqlite.memberIdentities.organisationId),
          eq(sqlite.users.id, sqlite.memberIdentities.userId),
        ),
      )
      .leftJoin(sqlite.fleets, eq(sqlite.fleets.id, sqlite.users.agentFleetId))
      .leftJoin(sqlite.ships, eq(sqlite.ships.id, sqlite.users.agentShipId))
      .where(
        and(
          eq(sqlite.memberIdentities.provider, account.provider),
          eq(sqlite.memberIdentities.externalOrganisation, account.externalOrganisation),
          eq(sqlite.memberIdentities.subject, account.subject),
        ),
      );
    return row satisfies MatchedMember | undefined;
  });

/**
 * The member a provider account signs in as, registered or through a link, read from the SQLite
 * schema. Reads run in `db`, so a caller may pass its own transaction.
 */
export function findSignedInMemberSqlite(db: SqliteReader, account: SignInAccount) {
  return resolveSignedInMember(
    account,
    () => registeredSqlite(db, account),
    (linkable) => linkedSqlite(db, linkable),
  );
}
