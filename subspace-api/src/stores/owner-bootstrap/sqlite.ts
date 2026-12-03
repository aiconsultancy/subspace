import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import { pairedSubjectPrefix } from "../../identity";
import { deviceCascadeSqlite } from "../devices/sqlite";
import { type IssueActivityPublisher, publishAccessChangedSqlite } from "../issue-activity/sqlite";
import { pairingInviteEditsSqlite } from "../pairing-invite-ops/sqlite";
import type { OwnerBootstrap, OwnerBootstrapEdits, OwnerRequest } from "./contract";
import { bootstrapOwnerWith, ensureOrganisationWith, ensureOwnerWith } from "./policy";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();

/**
 * The SQLite operations of an owner bootstrap, in the caller's `BEGIN IMMEDIATE` transaction. That
 * transaction holds the database's write lock for its whole length, so none of these takes a row
 * lock of its own, and the owner and their devices are read without one.
 */
export function ownerEditsSqlite(tx: SqliteTransaction): OwnerBootstrapEdits {
  return {
    ...pairingInviteEditsSqlite(tx),
    ...deviceCascadeSqlite(tx),
    organisation: (externalId) =>
      Effect.gen(function* () {
        const [created] = yield* tx
          .insert(sqlite.organisations)
          .values({ provider: "pairing", externalId })
          .onConflictDoNothing()
          .returning({ id: sqlite.organisations.id });
        const id =
          created?.id ??
          (yield* tx
            .select({ id: sqlite.organisations.id })
            .from(sqlite.organisations)
            .where(
              and(
                eq(sqlite.organisations.provider, "pairing"),
                eq(sqlite.organisations.externalId, externalId),
              ),
            ))[0]!.id;
        return { id, created: Boolean(created) };
      }),
    lock: () => Effect.void,
    owner: (organisationId) =>
      tx
        .select()
        .from(sqlite.users)
        .where(
          and(
            eq(sqlite.users.organisationId, canonical(organisationId)),
            isNull(sqlite.users.agentRank),
            eq(sqlite.users.role, "admin"),
            sql`substr(${sqlite.users.subject}, 1, length(${pairedSubjectPrefix})) = ${pairedSubjectPrefix}`,
          ),
        )
        .orderBy(asc(sqlite.users.createdAt), asc(sqlite.users.id))
        .limit(1)
        .pipe(Effect.map(([row]) => row)),
    activate: (userId) =>
      Effect.asVoid(
        tx
          .update(sqlite.users)
          .set({ active: true })
          .where(eq(sqlite.users.id, canonical(userId))),
      ),
    devices: (organisationId, userId) =>
      tx
        .select({
          id: sqlite.agentCredentials.id,
          userId: sqlite.agentCredentials.userId,
          fingerprint: sqlite.agentCredentials.fingerprint,
          revokedAt: sqlite.agentCredentials.revokedAt,
        })
        .from(sqlite.agentCredentials)
        .where(
          and(
            eq(sqlite.agentCredentials.organisationId, canonical(organisationId)),
            eq(sqlite.agentCredentials.userId, canonical(userId)),
            isNull(sqlite.agentCredentials.revokedAt),
          ),
        )
        .orderBy(asc(sqlite.agentCredentials.createdAt), asc(sqlite.agentCredentials.id)),
    audit: (rows) => Effect.asVoid(tx.insert(sqlite.auditLogs).values([...rows])),
  };
}

/** The pairing organisation's ID, created if new, in the caller's SQLite write transaction. */
export const ensureOrganisationSqlite = (tx: SqliteTransaction, externalId: string) =>
  ensureOrganisationWith(ownerEditsSqlite(tx), externalId);

/** The organisation's owner, created or restored as `ensureOwnerWith` does, in `tx`. */
export const ensureOwnerSqlite = (
  tx: SqliteTransaction,
  organisationId: string,
  request: OwnerRequest,
) => ensureOwnerWith(ownerEditsSqlite(tx), canonical(organisationId), request);

/**
 * The owner bootstrap in its own SQLite write transaction, which commits or rolls back whole. Only
 * reactivating a deactivated owner changes an access column, so only that publishes, after commit.
 */
export const bootstrapOwnerSqlite = (
  db: SqliteDatabase,
  publish: IssueActivityPublisher,
  request: OwnerBootstrap,
) =>
  db.transaction((tx) =>
    Effect.gen(function* () {
      const result = yield* bootstrapOwnerWith(ownerEditsSqlite(tx), request);
      if (result.ownerReactivated)
        yield* publishAccessChangedSqlite(db, publish, result.organisationId);
      return result;
    }),
  );
