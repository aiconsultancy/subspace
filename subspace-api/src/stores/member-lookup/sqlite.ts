import { and, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import { activityJoin, memberQueries } from "../sign-in-queries";
import {
  type LinkableAccount,
  type MatchedMember,
  reservedSubjectPrefixes,
  resolveSignedInMember,
  type SignInAccount,
} from "./lookup";

/** A database or one of its owning transactions; the lookup starts no transaction itself. */
type SqliteReader = Pick<SqliteDatabase, "select">;
const query = memberQueries(sqlite);

/** The stored row, including inactive members and reserved subjects, in the caller's transaction. */
export const findMemberBySubjectSqlite = (
  db: SqliteReader,
  organisationId: string,
  subject: string,
) =>
  db
    .select()
    .from(sqlite.users)
    .where(and(eq(sqlite.users.organisationId, organisationId), eq(sqlite.users.subject, subject)))
    .pipe(Effect.map(([row]) => row));

/** SQLite has no `starts_with`, so the subject's leading characters must differ from the prefix. */
const notStartingWith = (prefix: string) =>
  sql`substr(${sqlite.users.subject}, 1, length(${prefix})) <> ${prefix}`;

const registeredSqlite = (db: SqliteReader, account: SignInAccount) =>
  db
    .select({ ...query.fields, activityAt: sqlite.memberActivity.lastActiveAt })
    .from(sqlite.users)
    .leftJoin(sqlite.memberActivity, activityJoin(sqlite))
    .leftJoin(sqlite.fleets, query.fleetJoin)
    .leftJoin(sqlite.ships, query.shipJoin)
    .innerJoin(sqlite.organisations, query.organisationJoin)
    .where(query.registered(account, reservedSubjectPrefixes.map(notStartingWith)))
    .pipe(Effect.map(([row]) => row satisfies MatchedMember | undefined));

const linkedSqlite = (db: SqliteReader, account: LinkableAccount) =>
  db
    .select({ ...query.fields, activityAt: sqlite.memberActivity.lastActiveAt })
    .from(sqlite.memberIdentities)
    .innerJoin(sqlite.users, query.identityJoin)
    .leftJoin(sqlite.memberActivity, activityJoin(sqlite))
    .leftJoin(sqlite.fleets, query.fleetJoin)
    .leftJoin(sqlite.ships, query.shipJoin)
    .where(query.linked(account))
    .pipe(Effect.map(([row]) => row satisfies MatchedMember | undefined));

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
