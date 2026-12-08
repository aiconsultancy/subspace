import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import type { AuditActor, AuditFields } from "../audit/contract";
import type { InviteRow, PairingInviteEdits } from "../pairing-invite-ops/contract";
import type { CallerRecheck, PeopleLookup } from "../people/contract";
import type { MemberRow } from "../member-lookup/lookup";
import type { agentCredentials } from "../../schema";

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

/** A pending invite with the device and issuer that decide whether it still pairs a device. */
export interface PendingInvite {
  readonly invite: InviteRow;
  readonly device: Pick<typeof agentCredentials.$inferSelect, "id" | "revokedAt"> | null;
  readonly issuer: Pick<MemberRow, "id" | "active" | "agentRank" | "role" | "tokenRole"> | null;
}

/** The Headscale enrolment an invite was issued with. */
export interface NetworkEnrolment {
  readonly keyId: string;
  readonly coordinator: string;
  readonly operator: boolean;
}

/**
 * The operations of an invite route's transaction, each run in the transaction its store opened.
 * PostgreSQL takes the organisation's lock first; SQLite's BEGIN IMMEDIATE serialises the writes.
 */
export interface InviteRouteEdits extends PairingInviteEdits {
  readonly callerRecheck: CallerRecheck;
  readonly people: PeopleLookup;
  readonly audit: (actor: AuditActor, fields: AuditFields) => Query<void>;
  /** The person a committed invite request ID was issued for, if the request committed. */
  readonly requestInvite: (
    organisationId: string,
    requestId: string,
  ) => Query<{ readonly memberId: string } | undefined>;
  /** The invite with this ID in the organisation, whatever its state. */
  readonly inviteRow: (organisationId: string, inviteId: string) => Query<InviteRow | undefined>;
  /** Revokes the invite if it is still pending, and returns the revoked row. */
  readonly revokePendingInvite: (
    organisationId: string,
    inviteId: string,
    now: Date,
  ) => Query<InviteRow | undefined>;
  /** Revokes an invite the issuer still owns if it is pending, in one guarded statement. */
  readonly revokeOwnPendingInvite: (
    organisationId: string,
    inviteId: string,
    userId: string,
    now: Date,
  ) => Query<InviteRow | undefined>;
  /** The device credential the invite paired, if it has been redeemed. */
  readonly redeemedDevice: (
    organisationId: string,
    inviteId: string,
  ) => Query<{ readonly id: string; readonly label: string | null } | undefined>;
  readonly recordNetwork: (inviteId: string, network: NetworkEnrolment) => Query<void>;
  /** The invite that names this enrolment key on this coordinator, if one committed. */
  readonly networkInvite: (
    organisationId: string,
    coordinator: string,
    keyId: string,
  ) => Query<InviteRow | undefined>;
}

/** An invite route's store: its pending list and its transactions. */
export interface InviteRouteStore {
  /** The organisation's pending invites, newest first, before the issuer rules leave any out. */
  readonly pendingInvites: (organisationId: string) => Query<readonly PendingInvite[]>;
  /**
   * Runs reads in one short transaction that writes nothing and takes no organisation lock: the
   * preflight that decides an issuance before its enrolment key is minted.
   */
  readonly snapshot: <A, E>(
    work: (edits: InviteRouteEdits) => Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | SqlError | EffectDrizzleQueryError>;
  /** Runs the work in one transaction; PostgreSQL first takes the organisation's lock. */
  readonly transaction: <A, E>(
    work: (edits: InviteRouteEdits) => Effect.Effect<A, E>,
    organisationId: string,
  ) => Effect.Effect<A, E | SqlError | EffectDrizzleQueryError>;
}
