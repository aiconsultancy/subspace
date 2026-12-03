import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import { type IssueActivityPublisher, publishAccessChangedSqlite } from "../issue-activity/sqlite";
import { usernameEditsSqlite } from "../usernames/sqlite";
import type { DevBootstrapEdits, DevSignIn } from "./contract";
import { existingDevTokenAllowedWith, localMemberWith } from "./policy";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

/**
 * The SQLite operations of a development sign-in, in the caller's `BEGIN IMMEDIATE` transaction. Its
 * write lock serialises first sign-ins and username allocation, so there is no organisation lock to
 * take. The initiative and membership inserts publish an access change after commit, as PostgreSQL
 * triggers do.
 */
export function devBootstrapEditsSqlite(
  tx: SqliteTransaction,
  accessChanged: (organisationId: string) => Effect.Effect<void>,
): DevBootstrapEdits {
  return {
    usernames: usernameEditsSqlite(tx),
    organisation: (externalId) =>
      Effect.gen(function* () {
        const [created] = yield* tx
          .insert(sqlite.organisations)
          .values({ provider: "dev", externalId })
          .onConflictDoNothing()
          .returning();
        if (created) return { id: created.id, created: true };
        const [existing] = yield* tx
          .select()
          .from(sqlite.organisations)
          .where(
            and(
              eq(sqlite.organisations.provider, "dev"),
              eq(sqlite.organisations.externalId, externalId),
            ),
          );
        return { id: existing!.id, created: false };
      }),
    memberWithSubject: (organisationId, subject) =>
      tx
        .select()
        .from(sqlite.users)
        .where(
          and(eq(sqlite.users.organisationId, organisationId), eq(sqlite.users.subject, subject)),
        )
        .pipe(Effect.map((rows) => rows[0])),
    addMember: (member) =>
      tx
        .insert(sqlite.users)
        .values(member)
        .returning()
        .pipe(Effect.map(([row]) => row!)),
    addFleet: (fleet) =>
      tx
        .insert(sqlite.fleets)
        .values(fleet)
        .returning()
        .pipe(Effect.map(([row]) => row!)),
    addInitiative: (initiative) =>
      tx
        .insert(sqlite.initiatives)
        .values(initiative)
        .returning()
        .pipe(
          Effect.map(([row]) => row!),
          Effect.tap(() => accessChanged(initiative.organisationId)),
        ),
    addMembership: (membership) =>
      tx
        .insert(sqlite.initiativeMemberships)
        .values(membership)
        .pipe(
          Effect.asVoid,
          Effect.tap(() => accessChanged(membership.organisationId)),
        ),
  };
}

/** A development sign-in on SQLite, in its own write transaction. */
export const localMemberSqlite = (
  db: SqliteDatabase,
  publish: IssueActivityPublisher,
  sign: DevSignIn,
) =>
  db.transaction((tx) =>
    localMemberWith(
      devBootstrapEditsSqlite(tx, (organisationId) =>
        publishAccessChangedSqlite(db, publish, organisationId),
      ),
      sign,
    ),
  );

export function existingDevTokenAllowedSqlite(db: SqliteDatabase, org: string, email: string) {
  const { organisations, users } = sqlite;
  return existingDevTokenAllowedWith(
    db.select({ id: organisations.id }).from(organisations).limit(1),
    db
      .select({ id: users.id })
      .from(users)
      .innerJoin(organisations, eq(users.organisationId, organisations.id))
      .where(
        and(
          eq(organisations.provider, "dev"),
          eq(organisations.externalId, org),
          eq(users.subject, email),
        ),
      ),
  );
}
