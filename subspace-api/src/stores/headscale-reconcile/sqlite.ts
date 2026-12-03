import { and, asc, eq, gt, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import { pairingInviteEditsSqlite } from "../pairing-invite-ops/sqlite";
import {
  headscaleBatchSize,
  type HeadscaleReconcileStore,
  type HeadscaleScanEdits,
} from "./contract";
import { scanHeadscaleBatch } from "./policy";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();

/**
 * The SQLite reconciliation statements, in the caller's `BEGIN IMMEDIATE` transaction. That lock is
 * the organisation's write lock, so the scan needs no row lock of its own.
 */
export function headscaleScanEditsSqlite(tx: SqliteTransaction): HeadscaleScanEdits {
  return {
    ...pairingInviteEditsSqlite(tx),
    candidates: ({ organisationId, coordinator, after }) =>
      tx
        .select({
          invite: sqlite.pairingInvites,
          member: sqlite.users,
          deviceRevoked: sql<number>`${sqlite.agentCredentials.revokedAt} IS NOT NULL`,
          expired: sql<number>`${sqlite.pairingInvites.expiresAt} <= ${sqlite.epochMilliseconds}`,
        })
        .from(sqlite.pairingInvites)
        .innerJoin(
          sqlite.users,
          and(
            eq(sqlite.users.id, sqlite.pairingInvites.userId),
            eq(sqlite.users.organisationId, sqlite.pairingInvites.organisationId),
          ),
        )
        .leftJoin(
          sqlite.agentCredentials,
          eq(sqlite.agentCredentials.pairingInviteId, sqlite.pairingInvites.id),
        )
        .where(
          and(
            eq(sqlite.pairingInvites.organisationId, canonical(organisationId)),
            eq(sqlite.pairingInvites.headscaleCoordinator, coordinator),
            isNotNull(sqlite.pairingInvites.headscaleKeyId),
            isNull(sqlite.pairingInvites.headscaleRemovedAt),
            after ? gt(sqlite.pairingInvites.id, canonical(after)) : undefined,
            or(
              isNotNull(sqlite.agentCredentials.revokedAt),
              isNotNull(sqlite.pairingInvites.revokedAt),
              isNull(sqlite.pairingInvites.redeemedAt),
            ),
          ),
        )
        .orderBy(asc(sqlite.pairingInvites.id))
        .limit(headscaleBatchSize)
        .pipe(
          Effect.map((rows) =>
            rows.map(({ invite, member, deviceRevoked, expired }) => ({
              invite,
              member,
              deviceRevoked: deviceRevoked === 1,
              expired: expired === 1,
            })),
          ),
        ),
    withdraw: (ids, revokedAt) =>
      tx
        .update(sqlite.pairingInvites)
        .set({ revokedAt })
        .where(inArray(sqlite.pairingInvites.id, ids.map(canonical)))
        .pipe(Effect.asVoid),
  };
}

/**
 * The SQLite reconciliation: the scan is one write transaction, which commits its withdrawals before
 * it returns, and each removal is marked in its own statement once the coordinator confirms it.
 */
export function sqliteHeadscaleReconcileStore(db: SqliteDatabase): HeadscaleReconcileStore {
  return {
    scan: (scan) => db.transaction((tx) => scanHeadscaleBatch(headscaleScanEditsSqlite(tx), scan)),
    markRemoved: (id, removedAt) =>
      db
        .update(sqlite.pairingInvites)
        .set({ headscaleRemovedAt: removedAt })
        .where(eq(sqlite.pairingInvites.id, canonical(id)))
        .pipe(Effect.asVoid),
  };
}
