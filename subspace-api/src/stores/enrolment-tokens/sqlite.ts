import { and, desc, eq } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import { enrolmentTokens } from "../../db/sqlite-schema";
import { type EnrolmentGrantInput, issuedEnrolmentGrant, newEnrolmentGrant } from "../../enrolment";
import { recordAuditSqlite } from "../audit/sqlite";
import { findFleetSqlite } from "../fleet-lookup/sqlite";
import type {
  EnrolmentTokenEdits,
  EnrolmentTokenReads,
  EnrolmentTokenStore,
  NewTokenRow,
} from "./contract";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];
type Reader = Pick<SqliteDatabase, "select">;

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();

const canonicalRow = (row: NewTokenRow): NewTokenRow => ({
  ...row,
  id: canonical(row.id),
  organisationId: canonical(row.organisationId),
  fleetId: canonical(row.fleetId),
  createdById: canonical(row.createdById),
});

/** Inserts a grant row in the caller's SQLite transaction. */
export function insertTokenSqlite(tx: SqliteTransaction, row: NewTokenRow) {
  return Effect.map(
    tx.insert(enrolmentTokens).values(canonicalRow(row)).returning(),
    ([stored]) => stored!,
  );
}

/**
 * Supplies the fleet provisioning transaction's grant on SQLite: the same token, hash and row as
 * the PostgreSQL grant, written in the caller's transaction, which audits its own provenance.
 */
export function insertEnrolmentTokenSqlite(tx: SqliteTransaction, input: EnrolmentGrantInput) {
  return Effect.gen(function* () {
    const { token, row } = newEnrolmentGrant(input);
    return issuedEnrolmentGrant(yield* insertTokenSqlite(tx, row), token);
  });
}

export function enrolmentTokenReadsSqlite(db: Reader): EnrolmentTokenReads {
  return {
    fleet: (organisationId, reference) =>
      Effect.map(findFleetSqlite(db, canonical(organisationId), reference), ([fleet]) => fleet),
    tokens: (organisationId, fleetId) =>
      db
        .select()
        .from(enrolmentTokens)
        .where(
          and(
            eq(enrolmentTokens.organisationId, canonical(organisationId)),
            eq(enrolmentTokens.fleetId, canonical(fleetId)),
          ),
        )
        .orderBy(desc(enrolmentTokens.createdAt), desc(enrolmentTokens.id)),
  };
}

/**
 * The SQLite writes of an issue or revocation, in the BEGIN IMMEDIATE transaction it opened. That
 * lock serialises the fleet read and the token write with other writers, so the rows need no
 * locks of their own.
 */
export function enrolmentTokenEditsSqlite(tx: SqliteTransaction): EnrolmentTokenEdits {
  return {
    ...enrolmentTokenReadsSqlite(tx),
    lockOrganisation: () => Effect.void,
    lockToken: (organisationId, fleetId, tokenId) =>
      Effect.map(
        tx
          .select()
          .from(enrolmentTokens)
          .where(
            and(
              eq(enrolmentTokens.organisationId, canonical(organisationId)),
              eq(enrolmentTokens.fleetId, canonical(fleetId)),
              eq(enrolmentTokens.id, canonical(tokenId)),
            ),
          ),
        ([row]) => row,
      ),
    insert: (row) => insertTokenSqlite(tx, row),
    revoke: (tokenId, revokedById, now) =>
      Effect.map(
        tx
          .update(enrolmentTokens)
          .set({ revokedAt: now, revokedById: canonical(revokedById) })
          .where(eq(enrolmentTokens.id, canonical(tokenId)))
          .returning(),
        ([row]) => row!,
      ),
    audit: (actor, fields) => Effect.asVoid(recordAuditSqlite(tx, actor, fields)),
  };
}

export function enrolmentTokenStoreSqlite(db: SqliteDatabase): EnrolmentTokenStore {
  return {
    reads: enrolmentTokenReadsSqlite(db),
    transaction: (work) => db.transaction((tx) => work(enrolmentTokenEditsSqlite(tx))),
  };
}
