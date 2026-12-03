import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import type { Provider } from "../../config";
import type { AuditActor, AuditFields } from "../audit/contract";
import type { CredentialEdits } from "../credential-management/contract";
import type { MemberRow } from "../member-lookup/lookup";
import type { InviteRow, PairingInviteEdits } from "../pairing-invite-ops/contract";

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

/**
 * An invite and whether the database's clock has expired it. Read under the organisation's lock in
 * the transaction, or before it, without a lock, for the decisions made outside the transaction.
 */
export interface LockedInvite {
  readonly invite: InviteRow;
  readonly expired: boolean;
}

/** A person and the provider of their organisation. */
export interface RedeemingMember {
  readonly member: MemberRow;
  readonly provider: Provider;
}

/** The operations of one redemption, run in the transaction its store opened. */
export interface RedemptionEdits {
  /** The invite's row, locked for update in PostgreSQL, with expiry judged by the database's clock. */
  readonly lockInvite: (
    organisationId: string,
    inviteId: string,
  ) => Query<LockedInvite | undefined>;
  /** The person, shared-locked in PostgreSQL, with the provider of their organisation. */
  readonly member: (organisationId: string, userId: string) => Query<RedeemingMember | undefined>;
  readonly invites: PairingInviteEdits;
  readonly credentials: CredentialEdits;
  readonly consume: (inviteId: string, redeemedAt: Date) => Query<void>;
  readonly audit: (actor: AuditActor, fields: AuditFields) => Query<void>;
}

export interface RedemptionStore {
  /** The invite, read without a transaction or lock, before the transaction and its checks. */
  readonly lookupInvite: (inviteId: string) => Query<LockedInvite | undefined>;
  /**
   * Runs the work in one transaction. PostgreSQL first takes the organisation's lock; SQLite's
   * `BEGIN IMMEDIATE` already holds the write lock for the whole transaction.
   */
  readonly transaction: <A, E>(
    organisationId: string,
    work: (tx: RedemptionEdits) => Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | SqlError | EffectDrizzleQueryError>;
  /** The UNIQUE constraint that a second redemption of one invite violates, as the backend names it. */
  readonly spentConstraint: string;
}
