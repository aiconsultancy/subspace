import { and, eq, inArray, isNotNull, ne, or, sql, type SQLWrapper } from "drizzle-orm";
import { Effect } from "effect";
import { type Database } from "../../db";
import { auditLogs, fleets, organisations, retiredUsernames, users } from "../../schema";
import type { OrganisationRef, UsernameEdits, UsernameRecord } from "./contract";
import { commandAudit } from "./policy";
import { canonicalName } from "./rules";

type Db = (typeof Database)["Service"];

/** The canonical form of a name column in SQL, matching the unique index on usernames. */
export const usernameKey = (column: SQLWrapper) => sql`lower(${column} COLLATE "C")`;

/**
 * Serialises username allocation in an organisation, with agent registration changes, which
 * take the same lock, until the transaction ends.
 */
export const lockUsernames = (db: Db, organisationId: string) =>
  db
    .select({ id: organisations.id })
    .from(organisations)
    .where(eq(organisations.id, organisationId))
    .for("no key update");

/**
 * Whether a record other than `userId` holds a name, as a username, an IRC nick or an agent's name:
 * an agent has one name, so a person's username is never another agent's name either.
 */
const heldByAnother = (key: string, userId: string) =>
  and(
    ne(users.id, userId),
    or(
      eq(usernameKey(users.username), key),
      eq(usernameKey(users.agentIrcNick), key),
      and(isNotNull(users.agentRank), eq(usernameKey(users.displayName), key)),
    ),
  );

const recordOf = (row: typeof users.$inferSelect): UsernameRecord => ({
  id: row.id,
  version: row.version,
  username: row.username,
  agentRank: row.agentRank,
});

/**
 * The PostgreSQL operations of a username transaction. The triggers keep the history: an update
 * that changes a username retires the old one, and a retired name cannot be taken by another
 * record, so `changeUsername` writes only the new value.
 */
export function usernameEditsPostgres(db: Db): UsernameEdits {
  return {
    lockOrganisation: (organisationId) => Effect.asVoid(lockUsernames(db, organisationId)),
    organisation: (organisation: OrganisationRef) =>
      Effect.map(
        db
          .select({ id: organisations.id })
          .from(organisations)
          .where(
            and(
              eq(organisations.provider, organisation.provider),
              eq(organisations.externalId, organisation.externalOrganisation),
            ),
          )
          .for("no key update"),
        (rows) => rows[0]?.id,
      ),
    recordOf: (organisationId, subject) =>
      Effect.map(
        db
          .select()
          .from(users)
          .where(and(eq(users.organisationId, organisationId), eq(users.subject, subject))),
        (rows) => (rows[0] ? recordOf(rows[0]) : undefined),
      ),
    nameHeldByAnother: (organisationId, key, userId) =>
      Effect.map(
        db
          .select({ id: users.id })
          .from(users)
          .where(and(eq(users.organisationId, organisationId), heldByAnother(key, userId))),
        (rows) => rows.length > 0,
      ),
    usernameHeldByAnother: (organisationId, key, userId) =>
      Effect.map(
        db
          .select({ id: users.id })
          .from(users)
          .where(
            and(
              eq(users.organisationId, organisationId),
              ne(users.id, userId),
              eq(usernameKey(users.username), key),
            ),
          ),
        (rows) => rows.length > 0,
      ),
    takenNames: (organisationId, keys) =>
      Effect.gen(function* () {
        const held = yield* db
          .select({
            username: sql<string | null>`${usernameKey(users.username)}`,
            nick: sql<string | null>`${usernameKey(users.agentIrcNick)}`,
            agentName: sql<
              string | null
            >`case when ${users.agentRank} is not null then ${usernameKey(users.displayName)} end`,
          })
          .from(users)
          .where(
            and(
              eq(users.organisationId, organisationId),
              or(
                inArray(usernameKey(users.username), keys),
                inArray(usernameKey(users.agentIrcNick), keys),
                and(isNotNull(users.agentRank), inArray(usernameKey(users.displayName), keys)),
              ),
            ),
          );
        const retired = yield* db
          .select({ name: retiredUsernames.name })
          .from(retiredUsernames)
          .where(
            and(
              eq(retiredUsernames.organisationId, organisationId),
              inArray(retiredUsernames.name, keys),
            ),
          );
        const taken = new Set([
          ...held.flatMap((row) => [row.username, row.nick, row.agentName]),
          ...retired.map((row) => row.name),
        ]);
        return new Set(keys.filter((key) => taken.has(key)));
      }),
    retiredByAnother: (organisationId, name, userId) =>
      Effect.map(
        db
          .select({ name: retiredUsernames.name })
          .from(retiredUsernames)
          .where(
            and(
              eq(retiredUsernames.organisationId, organisationId),
              eq(retiredUsernames.name, canonicalName(name)),
              userId ? ne(retiredUsernames.userId, userId) : undefined,
            ),
          ),
        (rows) => rows.length > 0,
      ),
    retiredHolder: (organisationId, name, userId) =>
      Effect.map(
        db
          .select({
            displayName: users.displayName,
            agentRank: users.agentRank,
            active: users.active,
            fleet: sql<string | null>`coalesce(${fleets.slug}, ${users.agentFleet})`,
          })
          .from(retiredUsernames)
          .innerJoin(
            users,
            and(
              eq(users.organisationId, retiredUsernames.organisationId),
              eq(users.id, retiredUsernames.userId),
            ),
          )
          .leftJoin(fleets, eq(fleets.id, users.agentFleetId))
          .where(
            and(
              eq(retiredUsernames.organisationId, organisationId),
              eq(retiredUsernames.name, canonicalName(name)),
              userId ? ne(retiredUsernames.userId, userId) : undefined,
            ),
          )
          .limit(1),
        (rows) => rows[0],
      ),
    releaseRetired: (organisationId, name) =>
      Effect.gen(function* () {
        yield* db.execute(sql`select set_config('subspace.release_username', 'on', true)`);
        const [released] = yield* db
          .delete(retiredUsernames)
          .where(
            and(
              eq(retiredUsernames.organisationId, organisationId),
              eq(retiredUsernames.name, canonicalName(name)),
            ),
          )
          .returning({ userId: retiredUsernames.userId });
        yield* db.execute(sql`select set_config('subspace.release_username', '', true)`);
        return released?.userId;
      }),
    changeUsername: (_organisationId, record, name) =>
      Effect.map(
        record.agentRank
          ? db
              .update(users)
              .set({
                agentIrcNick: name,
                username: name,
                version: record.version + 1,
                updatedAt: sql`now()`,
              })
              .where(eq(users.id, record.id))
          : db.update(users).set({ username: name }).where(eq(users.id, record.id)),
        () => true,
      ),
    audit: (organisationId, fields) =>
      Effect.asVoid(db.insert(auditLogs).values(commandAudit(organisationId, fields))),
  };
}
