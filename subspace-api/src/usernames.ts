import { and, asc, eq, isNull } from "drizzle-orm";
import { Context, Effect, Schedule } from "effect";
import { type Database } from "./db";
import { users } from "./schema";
import type { OrganisationRef } from "./stores/usernames/contract";
import {
  allocateUsernameWith,
  releaseUsernameWith,
  setUsernameWith,
  validateSetUsername,
} from "./stores/usernames/policy";
import { lockUsernames, usernameEditsPostgres } from "./stores/usernames/postgres";
import type { NameSource } from "./stores/usernames/rules";

export {
  allocatedUsername,
  builtInReservedUsernames,
  canonicalName,
  foldName,
  isReservedUsername,
  maxUsernameLength,
  nameParts,
  settableUsername,
  UsernameRefused,
  usernameCandidates,
} from "./stores/usernames/rules";
export type { NameSource } from "./stores/usernames/rules";
export { lockUsernames, usernameKey } from "./stores/usernames/postgres";

type Db = (typeof Database)["Service"];

/** The operator's reserved names from RESERVED_USERNAMES, in lower case. */
export const ReservedUsernames = Context.Reference<ReadonlySet<string>>(
  "subspace/ReservedUsernames",
  { defaultValue: () => new Set() },
);

/**
 * The first candidate username for a person in an organisation that no record holds as a
 * username, an IRC nick or an agent's name, that was never issued and retired, and that is not
 * reserved. Call it inside a transaction that holds `lockUsernames`; the unique index and the
 * retirement trigger are the final guarantee.
 */
export const allocateUsername = (
  db: Db,
  organisationId: string,
  source: NameSource,
  reserved: ReadonlySet<string>,
) => allocateUsernameWith(usernameEditsPostgres(db), organisationId, source, reserved);

/**
 * Whether a name was retired by a record other than `userId`, so it may not be given to that
 * record. A record may take back a name it retired itself.
 */
export const retiredByAnother = (
  db: Db,
  organisationId: string,
  name: string,
  userId: string | undefined,
) => usernameEditsPostgres(db).retiredByAnother(organisationId, name, userId);

/**
 * The record that retired a name, if a record other than `userId` did, so it may not be given to
 * that record: its name, rank, state and fleet, for a refusal that names it.
 */
export const retiredHolder = (
  db: Db,
  organisationId: string,
  name: string,
  userId: string | undefined,
) => usernameEditsPostgres(db).retiredHolder(organisationId, name, userId);

/**
 * Gives every person without a username one, oldest first within each organisation, by the same
 * rule as registration. Agents already have theirs from their IRC nicks.
 *
 * Run it after the schema migrations have committed, never inside them: each batch is its own
 * short transaction that locks the organisation's row before it touches any user, so it never
 * holds a lock on the whole users table while it waits, and a failed batch is retried. It only
 * fills in missing usernames, in a fixed order, so it is deterministic and safe to run again or
 * from several instances at once.
 */
export const backfillUsernames = (db: Db, reserved: ReadonlySet<string>, batchSize = 100) =>
  Effect.gen(function* () {
    const missing = and(isNull(users.username), isNull(users.agentRank));
    const organisationIds = yield* db
      .selectDistinct({ id: users.organisationId })
      .from(users)
      .where(missing)
      .orderBy(users.organisationId);
    let total = 0;
    for (const { id: organisationId } of organisationIds) {
      for (;;) {
        const done = yield* db
          .transaction((tx) =>
            Effect.gen(function* () {
              yield* lockUsernames(tx, organisationId);
              const people = yield* tx
                .select({ id: users.id, displayName: users.displayName, email: users.email })
                .from(users)
                .where(and(eq(users.organisationId, organisationId), missing))
                .orderBy(asc(users.createdAt), asc(users.id))
                .limit(batchSize);
              for (const person of people) {
                const username = yield* allocateUsername(
                  tx,
                  organisationId,
                  { name: person.displayName, email: person.email },
                  reserved,
                );
                yield* tx
                  .update(users)
                  .set({ username })
                  .where(and(eq(users.id, person.id), isNull(users.username)));
              }
              return people.length;
            }),
          )
          .pipe(Effect.retry({ times: 4, schedule: Schedule.exponential("200 millis") }));
        total += done;
        if (done < batchSize) break;
      }
    }
    return total;
  });

/**
 * Sets a member's or an agent's username explicitly, as the username command does: so that the
 * owner of an existing IRC account is given that account's name, or an agent that had to be
 * registered again gets its old nick back. For an agent the name is its IRC nick. An operator's
 * reserved name is allowed; Ergo's service and guest names, and a name another record holds as
 * its username, IRC nick or agent name, are refused (a record's own name may be set again). A
 * name another record retired is refused unless `reuseRetired`, which releases it to this record.
 * The old name is retired by the database, and every change is audited.
 */
export const setUsername = (
  db: Db,
  identity: OrganisationRef & { subject: string },
  name: string,
  options: { reuseRetired?: boolean } = {},
) =>
  Effect.flatMap(validateSetUsername(name), (valid) =>
    db.transaction((tx) => setUsernameWith(usernameEditsPostgres(tx), identity, valid, options)),
  );

/**
 * Releases a retired name, as `bun run auth:username --release` does, so that it may be allocated
 * or given again. Audited.
 */
export const releaseUsername = (db: Db, organisation: OrganisationRef, name: string) =>
  db.transaction((tx) => releaseUsernameWith(usernameEditsPostgres(tx), organisation, name));
