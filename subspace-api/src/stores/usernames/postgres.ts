import { and, eq, sql, type SQLWrapper } from "drizzle-orm";
import { Effect } from "effect";
import { type Database } from "../../db";
import { auditLogs, fleets, organisations, retiredUsernames, users } from "../../schema";
import type { OrganisationRef, UsernameEdits } from "./contract";
import { commandAudit } from "./policy";
import { takenNamesFrom, usernameQueries } from "./queries";

type Db = (typeof Database)["Service"];

/** The canonical form of a name column in SQL, matching the unique index on usernames. */
export const usernameKey = (column: SQLWrapper) => sql`lower(${column} COLLATE "C")`;

const queries = usernameQueries({ fleets, retiredUsernames, users }, usernameKey);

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
        db.select(queries.recordFields).from(users).where(queries.record(organisationId, subject)),
        ([row]) => row,
      ),
    nameHeldByAnother: (organisationId, key, userId) =>
      Effect.map(
        db
          .select({ id: users.id })
          .from(users)
          .where(queries.nameHeldByAnother(organisationId, key, userId)),
        (rows) => rows.length > 0,
      ),
    usernameHeldByAnother: (organisationId, key, userId) =>
      Effect.map(
        db
          .select({ id: users.id })
          .from(users)
          .where(queries.usernameHeldByAnother(organisationId, key, userId)),
        (rows) => rows.length > 0,
      ),
    takenNames: (organisationId, keys) =>
      Effect.gen(function* () {
        const heldRows = yield* db
          .select(queries.heldFields)
          .from(users)
          .where(queries.heldNames(organisationId, keys));
        const retiredRows = yield* db
          .select({ name: retiredUsernames.name })
          .from(retiredUsernames)
          .where(queries.retiredNames(organisationId, keys));
        return takenNamesFrom(heldRows, retiredRows, keys);
      }),
    retiredByAnother: (organisationId, name, userId) =>
      Effect.map(
        db
          .select({ name: retiredUsernames.name })
          .from(retiredUsernames)
          .where(queries.retiredByAnother(organisationId, name, userId)),
        (rows) => rows.length > 0,
      ),
    retiredHolder: (organisationId, name, userId) =>
      Effect.map(
        db
          .select(queries.holderFields)
          .from(retiredUsernames)
          .innerJoin(users, queries.holderJoin)
          .leftJoin(fleets, queries.holderFleetJoin)
          .where(queries.retiredByAnother(organisationId, name, userId))
          .limit(1),
        (rows) => rows[0],
      ),
    releaseRetired: (organisationId, name) =>
      Effect.gen(function* () {
        yield* db.execute(sql`select set_config('subspace.release_username', 'on', true)`);
        const [released] = yield* db
          .delete(retiredUsernames)
          .where(queries.retiredName(organisationId, name))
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
