import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { RevokedDevice } from "../../device-revocation";
import type { AuditFields } from "../audit/contract";
import type { DeviceCascade } from "../devices/contract";
import type { MemberRow } from "../member-lookup/lookup";
import type { PairingInviteEdits } from "../pairing-invite-ops/contract";

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

/** The owner bootstrap command's options, as `pairing-owner.ts` exports them. */
export interface OwnerBootstrap {
  /** The pairing organisation's external ID, which IRC_AUTH_ORGANISATION names after `pairing:`. */
  readonly externalOrganisation: string;
  /** The owner's name and e-mail, needed only to create the owner. */
  readonly displayName?: string;
  readonly email?: string | null;
  /** The invite's lifetime in seconds. */
  readonly lifetime: number;
  /** Whether to restore an existing deactivated owner before issuing an invite. */
  readonly reactivate?: boolean;
  /**
   * What becomes of the owner's device credentials that are not revoked: `revoke` them, for a lost
   * or stolen workstation, or `keep` them, letting a reactivated owner's devices sign in again.
   * Reactivating an owner who has any needs one of the two.
   */
  readonly devices?: "revoke" | "keep";
  readonly reserved: ReadonlySet<string>;
}

/** The organisation lock an owner write takes: `FOR NO KEY UPDATE`, or `FOR UPDATE` for initiatives. */
export type OrganisationLock = "no key update" | "update";

/** An owner request: the bootstrap command's, or the fleet provisioner's, which never reactivates. */
export type OwnerRequest = Pick<OwnerBootstrap, "displayName" | "email" | "reserved"> &
  (
    | { readonly command: "auth:owner"; readonly reactivate?: boolean }
    | { readonly command: "auth:provision-fleet" }
  );

/** An audit row the owner bootstrap command writes on the API host, under the integration actor. */
export type HostAudit = AuditFields & {
  readonly organisationId: string;
  readonly actorType: "integration";
  readonly actorId: null;
  readonly actorDisplayName: string;
  readonly source: "cli";
};

/** The organisation and owner operations of one owner transaction. */
export interface OwnerEdits {
  /** Creates the pairing organisation if it is new, and returns its ID and whether this created it. */
  readonly organisation: (
    externalId: string,
  ) => Query<{ readonly id: string; readonly created: boolean }>;
  /** Locks the organisation for the rest of the transaction, at the strength the caller needs. */
  readonly lock: (organisationId: string, lock: OrganisationLock) => Query<void>;
  /** The organisation's owner: its earliest administrator who signs in only with paired devices. */
  readonly owner: (organisationId: string) => Query<MemberRow | undefined>;
  /** Restores a deactivated member. */
  readonly activate: (userId: string) => Query<void>;
  /** The device credentials of a person that are not revoked, oldest first. */
  readonly devices: (organisationId: string, userId: string) => Query<readonly RevokedDevice[]>;
  readonly audit: (rows: readonly HostAudit[]) => Query<void>;
}

/**
 * The operations of one owner bootstrap transaction, bound to a backend's transaction. The caller
 * opens that transaction and holds the write lock for it: PostgreSQL's locks, or SQLite's `BEGIN
 * IMMEDIATE`. Operations never open a transaction themselves.
 */
export type OwnerBootstrapEdits = OwnerEdits & PairingInviteEdits & DeviceCascade;
