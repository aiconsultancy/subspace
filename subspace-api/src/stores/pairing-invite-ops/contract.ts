import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { IssuerAuthority } from "../../identity";
import type { agentCredentials, pairingInvites, users } from "../../schema";
import type { MemberRow } from "../member-lookup/lookup";
import type { NameSource } from "../usernames/rules";

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

export type InviteRow = typeof pairingInvites.$inferSelect;
export type IssuingDevice = Pick<typeof agentCredentials.$inferSelect, "revokedAt">;

/** A new paired person's row. */
export interface NewMember {
  readonly id: string;
  readonly organisationId: string;
  readonly subject: string;
  readonly displayName: string;
  readonly email: string | null;
  readonly role: (typeof users.$inferInsert)["role"];
  readonly username: string;
}

/** A new invite's row. Its token is never stored: only the hash of the whole text. */
export interface NewInvite {
  readonly id: string;
  readonly organisationId: string;
  readonly userId: string;
  readonly tokenHash: string;
  readonly expiresAt: Date;
  readonly createdById: string | null;
  readonly createdByCredentialId: string | null;
  readonly issuerAuthority: IssuerAuthority | null;
}

/**
 * The operations of one pairing invite transaction, bound to a backend's transaction. The caller
 * opens that transaction and holds the organisation's write lock for it: PostgreSQL's organisation
 * row lock, or SQLite's `BEGIN IMMEDIATE`. Operations never open a transaction themselves.
 */
export interface PairingInviteEdits {
  /** The database's clock, read in this transaction: the instant that redemption judges expiry by. */
  readonly now: (organisationId: string) => Query<Date>;
  readonly allocateUsername: (
    organisationId: string,
    source: NameSource,
    reserved: ReadonlySet<string>,
  ) => Query<string>;
  readonly insertMember: (values: NewMember) => Query<MemberRow>;
  /** Revokes a person's pending invites that are not yet expired, and returns their IDs. */
  readonly revokePending: (
    organisationId: string,
    userId: string,
    now: Date,
  ) => Query<readonly { readonly id: string }[]>;
  readonly insertInvite: (values: NewInvite) => Query<InviteRow>;
  /** The provider of an organisation, or undefined when it is absent. */
  readonly organisationProvider: (organisationId: string) => Query<string | undefined>;
  /** Whether a person has a linked provider account, excluding WorkOS when `workosSignInDisabled`. */
  readonly linkedAccount: (
    organisationId: string,
    userId: string,
    workosSignInDisabled: boolean,
  ) => Query<boolean>;
  /** Whether a person has a device that was never revoked. */
  readonly activeDevice: (organisationId: string, userId: string) => Query<boolean>;
  /** The device with this ID, or undefined when there is none. */
  readonly issuingDevice: (
    organisationId: string,
    credentialId: string,
  ) => Query<IssuingDevice | undefined>;
  /** The member with this ID, locked for share in PostgreSQL, or undefined when there is none. */
  readonly issuer: (organisationId: string, userId: string) => Query<MemberRow | undefined>;
}
