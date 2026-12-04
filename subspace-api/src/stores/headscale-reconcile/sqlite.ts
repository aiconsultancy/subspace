import { eq, inArray, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import { pairingInviteEditsSqlite } from "../pairing-invite-ops/sqlite";
import { candidateQueries } from "./candidates";
import {
  headscaleBatchSize,
  type HeadscaleReconcileStore,
  type HeadscaleScanEdits,
} from "./contract";
import { scanHeadscaleBatch } from "./policy";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

const candidates = candidateQueries(sqlite);

/**
 * The SQLite reconciliation statements, in the caller's `BEGIN IMMEDIATE` transaction. That lock is
 * the organisation's write lock, so the scan needs no row lock of its own.
 */
export function headscaleScanEditsSqlite(tx: SqliteTransaction): HeadscaleScanEdits {
  return {
    ...pairingInviteEditsSqlite(tx),
    candidates: (scan) =>
      tx
        .select({
          invite: sqlite.pairingInvites,
          member: sqlite.users,
          deviceRevoked: sql<number>`${sqlite.agentCredentials.revokedAt} IS NOT NULL`,
          expired: sql<number>`${sqlite.pairingInvites.expiresAt} <= ${sqlite.epochMilliseconds}`,
        })
        .from(sqlite.pairingInvites)
        .innerJoin(sqlite.users, candidates.memberJoin)
        .leftJoin(sqlite.agentCredentials, candidates.deviceJoin)
        .where(candidates.scope(scan))
        .orderBy(candidates.order)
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
        .where(inArray(sqlite.pairingInvites.id, [...ids]))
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
        .where(eq(sqlite.pairingInvites.id, id))
        .pipe(Effect.asVoid),
  };
}
