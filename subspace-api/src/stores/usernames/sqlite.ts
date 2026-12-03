import { and, eq, inArray, isNotNull, ne, not, or, type SQLWrapper, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import type { OrganisationRef, UsernameEdits, UsernameRecord } from "./contract";
import { commandAudit, releaseUsernameWith, setUsernameWith, validateSetUsername } from "./policy";
import { canonicalName } from "./rules";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

/** SQLite's lower() folds ASCII only, as the canonical form and PostgreSQL's COLLATE "C" do. */
const lowerName = (column: SQLWrapper) => sql`lower(${column})`;

/**
 * Whether a record other than `userId` holds the lower-case `key` as a username, nick or agent
 * name.
 */
const nameHeldBy = (key: string, userId: string) =>
  and(
    ne(sqlite.users.id, userId),
    or(
      eq(lowerName(sqlite.users.username), key),
      eq(lowerName(sqlite.users.agentIrcNick), key),
      and(isNotNull(sqlite.users.agentRank), eq(lowerName(sqlite.users.displayName), key)),
    ),
  );

const recordOf = (row: typeof sqlite.users.$inferSelect): UsernameRecord => ({
  id: row.id,
  version: row.version,
  username: row.username,
  agentRank: row.agentRank,
});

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
  return {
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
    recordOf: (organisationId, subject) =>
      tx
        .select()
        .from(sqlite.users)
        .where(
          and(eq(sqlite.users.organisationId, organisationId), eq(sqlite.users.subject, subject)),
        )
        .pipe(Effect.map((rows) => (rows[0] ? recordOf(rows[0]) : undefined))),
    nameHeldByAnother: (organisationId, key, userId) =>
      tx
        .select({ id: sqlite.users.id })
        .from(sqlite.users)
        .where(and(eq(sqlite.users.organisationId, organisationId), nameHeldBy(key, userId)))
        .pipe(Effect.map((rows) => rows.length > 0)),
    usernameHeldByAnother: (organisationId, key, userId) =>
      tx
        .select({ id: sqlite.users.id })
        .from(sqlite.users)
        .where(
          and(
            eq(sqlite.users.organisationId, organisationId),
            ne(sqlite.users.id, userId),
            eq(lowerName(sqlite.users.username), key),
          ),
        )
        .pipe(Effect.map((rows) => rows.length > 0)),
    takenNames: (organisationId, keys) =>
      Effect.gen(function* () {
        const held = yield* tx
          .select({
            username: sql<string | null>`${lowerName(sqlite.users.username)}`,
            nick: sql<string | null>`${lowerName(sqlite.users.agentIrcNick)}`,
            agentName: sql<
              string | null
            >`case when ${sqlite.users.agentRank} is not null then ${lowerName(sqlite.users.displayName)} end`,
          })
          .from(sqlite.users)
          .where(
            and(
              eq(sqlite.users.organisationId, organisationId),
              or(
                inArray(lowerName(sqlite.users.username), keys),
                inArray(lowerName(sqlite.users.agentIrcNick), keys),
                and(
                  isNotNull(sqlite.users.agentRank),
                  inArray(lowerName(sqlite.users.displayName), keys),
                ),
              ),
            ),
          );
        const retired = yield* tx
          .select({ name: sqlite.retiredUsernames.name })
          .from(sqlite.retiredUsernames)
          .where(
            and(
              eq(sqlite.retiredUsernames.organisationId, organisationId),
              inArray(sqlite.retiredUsernames.name, keys),
            ),
          );
        const taken = new Set([
          ...held.flatMap((row) => [row.username, row.nick, row.agentName]),
          ...retired.map((row) => row.name),
        ]);
        return new Set(keys.filter((key) => taken.has(key)));
      }),
    retiredByAnother: (organisationId, name, userId) =>
      tx
        .select({ name: sqlite.retiredUsernames.name })
        .from(sqlite.retiredUsernames)
        .where(
          and(
            eq(sqlite.retiredUsernames.organisationId, organisationId),
            eq(sqlite.retiredUsernames.name, canonicalName(name)),
            userId ? ne(sqlite.retiredUsernames.userId, userId) : undefined,
          ),
        )
        .pipe(Effect.map((rows) => rows.length > 0)),
    retiredHolder: (organisationId, name, userId) =>
      tx
        .select({
          displayName: sqlite.users.displayName,
          agentRank: sqlite.users.agentRank,
          active: sqlite.users.active,
          fleet: sql<string | null>`coalesce(${sqlite.fleets.slug}, ${sqlite.users.agentFleet})`,
        })
        .from(sqlite.retiredUsernames)
        .innerJoin(
          sqlite.users,
          and(
            eq(sqlite.users.organisationId, sqlite.retiredUsernames.organisationId),
            eq(sqlite.users.id, sqlite.retiredUsernames.userId),
          ),
        )
        .leftJoin(sqlite.fleets, eq(sqlite.fleets.id, sqlite.users.agentFleetId))
        .where(
          and(
            eq(sqlite.retiredUsernames.organisationId, organisationId),
            eq(sqlite.retiredUsernames.name, canonicalName(name)),
            userId ? ne(sqlite.retiredUsernames.userId, userId) : undefined,
          ),
        )
        .limit(1)
        .pipe(Effect.map((rows) => rows[0])),
    releaseRetired: (organisationId, name) =>
      tx
        .delete(sqlite.retiredUsernames)
        .where(
          and(
            eq(sqlite.retiredUsernames.organisationId, organisationId),
            eq(sqlite.retiredUsernames.name, canonicalName(name)),
          ),
        )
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
