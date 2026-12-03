import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import type { MemberRow } from "../member-lookup/lookup";
import type { InviteRow, PairingInviteEdits } from "../pairing-invite-ops/contract";

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError | SqlError>;

export const headscaleBatchSize = 25;

export type HeadscalePolicy = {
  readonly entraAdminRole: string | null;
  readonly workosSignInDisabled: boolean;
};

/** An invite that may still hold a coordinator key or node, with its person and its device state. */
export type HeadscaleCandidate = {
  readonly invite: InviteRow;
  readonly member: MemberRow;
  readonly deviceRevoked: boolean;
  readonly expired: boolean;
};

export type HeadscaleRemoval = { readonly id: string; readonly keyId: string };

export type HeadscaleScan = {
  readonly organisationId: string;
  readonly coordinator: string;
  readonly after: string | undefined;
  readonly policy: HeadscalePolicy;
};

export type HeadscaleBatch = {
  readonly after: string | undefined;
  readonly removals: readonly HeadscaleRemoval[];
};

/**
 * The operations of one reconciliation scan, bound to a backend's write transaction. The caller
 * opens that transaction and takes the organisation's write lock: PostgreSQL's row lock, or
 * SQLite's `BEGIN IMMEDIATE`.
 */
export interface HeadscaleScanEdits extends PairingInviteEdits {
  readonly candidates: (
    scan: Pick<HeadscaleScan, "organisationId" | "coordinator" | "after">,
  ) => Query<readonly HeadscaleCandidate[]>;
  readonly withdraw: (ids: readonly string[], revokedAt: Date) => Query<void>;
}

/** The reconciliation's database access. `scan` commits its withdrawals before it returns. */
export interface HeadscaleReconcileStore {
  readonly scan: (scan: HeadscaleScan) => Query<HeadscaleBatch>;
  readonly markRemoved: (id: string, removedAt: Date) => Query<void>;
}
