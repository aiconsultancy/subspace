import type { ServiceWrite } from "../service-switch/guard";
import { reissueServiceCredential } from "./policy";
import { and, asc, desc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import { agentCredentials, serviceAgents, users } from "../../db/sqlite-schema";
import { recordAuditSqlite } from "../audit/sqlite";
import { activeCredentialFingerprint } from "../sign-in-queries";
import type {
  CredentialEdits,
  CredentialInsert,
  CredentialReads,
  CredentialStore,
} from "./contract";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

export function credentialReadsSqlite(db: Pick<SqliteDatabase, "select">): CredentialReads {
  return {
    activeCredential: (fingerprint) =>
      db
        .select()
        .from(agentCredentials)
        .where(activeCredentialFingerprint(agentCredentials, fingerprint))
        .pipe(Effect.map(([row]) => row)),
    revokedInOrganisation: (organisationId, fingerprint) =>
      db
        .select({ id: agentCredentials.id })
        .from(agentCredentials)
        .where(
          and(
            eq(agentCredentials.organisationId, organisationId),
            eq(agentCredentials.fingerprint, fingerprint),
            isNotNull(agentCredentials.revokedAt),
          ),
        )
        .limit(1)
        .pipe(Effect.map((rows) => rows.length > 0)),
    agentExists: (organisationId, agentId) =>
      db
        .select({ id: users.id })
        .from(users)
        .where(
          and(
            eq(users.organisationId, organisationId),
            eq(users.id, agentId),
            isNotNull(users.agentRank),
          ),
        )
        .pipe(Effect.map((rows) => rows.length > 0)),
    isServiceAgent: (organisationId, agentId) =>
      db
        .select({ id: serviceAgents.userId })
        .from(serviceAgents)
        .where(
          and(eq(serviceAgents.organisationId, organisationId), eq(serviceAgents.userId, agentId)),
        )
        .pipe(Effect.map((rows) => rows.length > 0)),
    listCredentials: (organisationId, agentId) =>
      db
        .select()
        .from(agentCredentials)
        .where(
          and(
            eq(agentCredentials.organisationId, organisationId),
            eq(agentCredentials.userId, agentId),
          ),
        )
        .orderBy(desc(agentCredentials.createdAt), asc(agentCredentials.id)),
  };
}

/**
 * The SQLite mutations, each in the transaction a caller opened. The write transaction is
 * `BEGIN IMMEDIATE`, so it needs no lock of its own.
 */
export function credentialEditsSqlite(tx: SqliteTransaction): CredentialEdits {
  return {
    ...credentialReadsSqlite(tx),
    insert: (values) => insertCredential(tx, values, "ordinary"),
    lockCredential: (organisationId, agentId, credentialId) =>
      tx
        .select()
        .from(agentCredentials)
        .where(
          and(
            eq(agentCredentials.organisationId, organisationId),
            eq(agentCredentials.userId, agentId),
            eq(agentCredentials.id, credentialId),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    revoke: (credentialId, revokedById) =>
      tx
        .update(agentCredentials)
        .set({ revokedAt: new Date(), revokedById })
        .where(eq(agentCredentials.id, credentialId))
        .returning()
        .pipe(Effect.map(([row]) => row!)),
    audit: (actor, fields) => Effect.asVoid(recordAuditSqlite(tx, actor, fields)),
  };
}

export function credentialStoreSqlite(db: SqliteDatabase): CredentialStore {
  return {
    reads: credentialReadsSqlite(db),
    transaction: (work) => db.transaction((tx) => work(credentialEditsSqlite(tx))),
  };
}

/** The trigger consumes the restoration mark in the same statement. Only the leased issuer gets this operation. */
export function serviceReissueSqlite(tx: SqliteTransaction, lease: ServiceWrite) {
  return reissueServiceCredential(tx, lease, (locked) => ({
    ...credentialReadsSqlite(locked),
    audit: (actor, fields) => Effect.asVoid(recordAuditSqlite(locked, actor, fields)),
    insertRestoration: (values) => insertCredential(locked, values, "restore"),
  }));
}

function insertCredential(
  tx: SqliteTransaction,
  values: CredentialInsert,
  purpose: "ordinary" | "restore",
) {
  // The conflict target is the active-fingerprint index alone, and its update never runs: a
  // conflict returns no row, while any other violation fails the statement.
  return tx
    .insert(agentCredentials)
    .values({ ...values, restoreService: purpose === "restore" })
    .onConflictDoUpdate({
      target: [agentCredentials.fingerprint],
      targetWhere: isNull(agentCredentials.revokedAt),
      set: { fingerprint: sql`excluded.fingerprint` },
      setWhere: sql`false`,
    })
    .returning()
    .pipe(Effect.map(([row]) => row));
}
