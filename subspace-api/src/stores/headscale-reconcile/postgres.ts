import { eq, inArray, sql } from "drizzle-orm";
import { Effect } from "effect";
import { type Database } from "../../db";
import { lockOrganisation } from "../../organisation-lock";
import { agentCredentials, pairingInvites, users } from "../../schema";
import { pairingInviteEditsPostgres } from "../pairing-invite-ops/postgres";
import { candidateQueries } from "./candidates";
import {
  headscaleBatchSize,
  type HeadscaleReconcileStore,
  type HeadscaleScanEdits,
} from "./contract";
import { scanHeadscaleBatch } from "./policy";

type Db = (typeof Database)["Service"];

const candidates = candidateQueries({ pairingInvites, users, agentCredentials });

/** The PostgreSQL reconciliation statements, run in the caller's transaction. */
export function headscaleScanEditsPostgres(tx: Db): HeadscaleScanEdits {
  return {
    ...pairingInviteEditsPostgres(tx),
    candidates: (scan) =>
      tx
        .select({
          invite: pairingInvites,
          member: users,
          deviceRevoked: sql<boolean>`${agentCredentials.revokedAt} IS NOT NULL`,
          expired: sql<boolean>`${pairingInvites.expiresAt} <= clock_timestamp()`,
        })
        .from(pairingInvites)
        .innerJoin(users, candidates.memberJoin)
        .leftJoin(agentCredentials, candidates.deviceJoin)
        .where(candidates.scope(scan))
        .orderBy(candidates.order)
        .limit(headscaleBatchSize),
    withdraw: (ids, revokedAt) =>
      tx
        .update(pairingInvites)
        .set({ revokedAt })
        .where(inArray(pairingInvites.id, [...ids]))
        .pipe(Effect.asVoid),
  };
}

export function postgresHeadscaleReconcileStore(db: Db): HeadscaleReconcileStore {
  return {
    scan: (scan) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          // Redemption takes the same lock, so an invite cannot pair while its node is removed.
          yield* lockOrganisation(tx, scan.organisationId);
          return yield* scanHeadscaleBatch(headscaleScanEditsPostgres(tx), scan);
        }),
      ),
    markRemoved: (id, removedAt) =>
      db
        .update(pairingInvites)
        .set({ headscaleRemovedAt: removedAt })
        .where(eq(pairingInvites.id, id))
        .pipe(Effect.asVoid),
  };
}
