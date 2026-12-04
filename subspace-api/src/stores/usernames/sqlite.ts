import { and, eq, not, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import type { OrganisationRef, UsernameEdits, UsernameRecord } from "./contract";
import { commandAudit, releaseUsernameWith, setUsernameWith, validateSetUsername } from "./policy";
import { usernameQueries } from "./queries";
import { canonicalName } from "./rules";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

/** SQLite's lower() folds ASCII only, as the canonical form and PostgreSQL's COLLATE "C" do. */
const lowerName = (column: SQLWrapper) => sql`lower(${column})`;

/** Record the released name in the same transaction as the successful username update. */
export function retireChangedUsernameSqlite(
  tx: SqliteTransaction,
  organisationId: string,
  record: Pick<UsernameRecord, "id" | "username">,
  next: string | null,
) {
  if (record.username === null) return Effect.void;
  const previous = canonicalName(record.username);
  if (next !== null && previous === canonicalName(next)) return Effect.void;
  return tx
    .insert(sqlite.retiredUsernames)
    .values({ organisationId, name: previous, userId: record.id })
    .onConflictDoNothing()
    .pipe(Effect.asVoid);
}

/**
 * The SQLite operations of a username transaction. The caller's `BEGIN IMMEDIATE` holds the write
 * lock that PostgreSQL takes on the organisation row, so `lockOrganisation` has nothing to take.
 * There are no triggers: `changeUsername` retires the name the record held, and checks for a
 * retired name in the same statement that writes the new one.
 */
export function usernameEditsSqlite(tx: SqliteTransaction): UsernameEdits {
  const { retiredName, ...reads } = usernameQueries(
    sqlite,
    lowerName,
    <Row extends object>(query: SQL) => tx.all<Row>(query),
  );
  return {
    ...reads,
    lockOrganisation: () => Effect.void,
    organisation: (organisation: OrganisationRef) =>
      tx
        .select({ id: sqlite.organisations.id })
        .from(sqlite.organisations)
        .where(
          and(
            eq(sqlite.organisations.provider, organisation.provider),
            eq(sqlite.organisations.externalId, organisation.externalOrganisation),
          ),
        )
        .pipe(Effect.map((rows) => rows[0]?.id)),
    releaseRetired: (organisationId, name) =>
      tx
        .delete(sqlite.retiredUsernames)
        .where(retiredName(organisationId, name))
        .returning({ userId: sqlite.retiredUsernames.userId })
        .pipe(Effect.map(([released]) => released?.userId)),
    changeUsername: (organisationId, record, name) =>
      Effect.gen(function* () {
        const retiredByAnotherNow = sql`exists (select 1 from ${sqlite.retiredUsernames} where ${sqlite.retiredUsernames.organisationId} = ${organisationId} and ${sqlite.retiredUsernames.name} = ${canonicalName(name)} and ${sqlite.retiredUsernames.userId} <> ${record.id})`;
        const changed = yield* tx
          .update(sqlite.users)
          .set(
            record.agentRank
              ? {
                  agentIrcNick: name,
                  username: name,
                  version: record.version + 1,
                  updatedAt: sqlite.epochMilliseconds,
                }
              : { username: name },
          )
          .where(
            and(
              eq(sqlite.users.organisationId, organisationId),
              eq(sqlite.users.id, record.id),
              not(retiredByAnotherNow),
            ),
          )
          .returning({ id: sqlite.users.id });
        if (changed.length !== 1) return false;
        yield* retireChangedUsernameSqlite(tx, organisationId, record, name);
        return true;
      }),
    audit: (organisationId, fields) =>
      tx.insert(sqlite.auditLogs).values(commandAudit(organisationId, fields)).pipe(Effect.asVoid),
  };
}

/** The username command's set operation on SQLite, in its own `BEGIN IMMEDIATE` transaction. */
export const setUsernameSqlite = (
  db: SqliteDatabase,
  identity: OrganisationRef & { subject: string },
  name: string,
  options: { reuseRetired?: boolean } = {},
) =>
  Effect.flatMap(validateSetUsername(name), (valid) =>
    db.transaction((tx) => setUsernameWith(usernameEditsSqlite(tx), identity, valid, options)),
  );

/** The username command's release on SQLite, in its own `BEGIN IMMEDIATE` transaction. */
export const releaseUsernameSqlite = (
  db: SqliteDatabase,
  organisation: OrganisationRef,
  name: string,
) => db.transaction((tx) => releaseUsernameWith(usernameEditsSqlite(tx), organisation, name));
