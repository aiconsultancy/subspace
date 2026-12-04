import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import type { PrincipalIdentity } from "../../auth";
import type { Member } from "../../identity";
import type { AuditInput } from "../audit/contract";
import type { MemberRow, SignedInMember, SignInAccount } from "../member-lookup/lookup";
import type { ProviderOrganisationClaim } from "../provider-organisations/contract";
import type { NameSource } from "../usernames/rules";

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

/** A provider account's organisation, as registration names it. */
export type ProviderAccount = Pick<PrincipalIdentity, "provider" | "externalOrganisation">;

/** A new member's row. `tokenRole` and `active` take their column defaults when absent. */
export interface MemberValues {
  readonly organisationId: string;
  readonly subject: string;
  readonly displayName: string;
  readonly email: string | null;
  readonly role: Member["role"];
  readonly username: string;
  readonly tokenRole?: Member["tokenRole"];
  readonly active?: boolean;
}

/** The columns a membership command changes. Its profile changes only while the member is active. */
export interface MemberChange {
  readonly displayName?: string;
  readonly email?: string | null;
  readonly role?: Member["role"];
  readonly active: boolean;
  readonly username: string;
}

/** The audit row a registration writes: attributed to a member, or to the membership command. */
export type AuditWrite = Omit<AuditInput, "actorId"> & { readonly actorId: string | null };

/** A pending invite that a member's loss of the right to issue it revoked. */
export interface RevokedInvite {
  readonly id: string;
  readonly userId: string;
}

/**
 * The operations of one write transaction. Each backend's transaction supplies the locks that its
 * claim and organisation row rely on, or the write lock where it holds one instead.
 */
export interface MemberEdits {
  readonly claim: (identity: PrincipalIdentity) => Query<ProviderOrganisationClaim>;
  /** The member a provider account signs in as, read in this transaction. */
  readonly signedIn: (account: SignInAccount) => Query<SignedInMember | undefined>;
  /** Serialises the organisation's member, username and invite changes until the transaction ends. */
  readonly lockOrganisation: (organisationId: string) => Query<void>;
  /** Creates the provider organisation's Subspace organisation if it is missing. */
  readonly insertOrganisation: (account: ProviderAccount) => Query<void>;
  /** The Subspace organisation of a provider organisation, locked for the transaction. */
  readonly organisationForUpdate: (account: ProviderAccount) => Query<string>;
  readonly memberBySubject: (
    organisationId: string,
    subject: string,
  ) => Query<MemberRow | undefined>;
  /** The username a member row holds, or undefined when no row has the member's ID. */
  readonly usernameOf: (memberId: string) => Query<string | null | undefined>;
  readonly allocateUsername: (
    organisationId: string,
    source: NameSource,
    reserved: ReadonlySet<string>,
  ) => Query<string>;
  /** Inserts a registered member, or returns undefined when another writer registered the subject. */
  readonly insertRegistered: (values: MemberValues) => Query<MemberRow | undefined>;
  readonly insertMember: (values: MemberValues) => Query<MemberRow>;
  /** Updates the member already read in this transaction, comparing its stored access columns. */
  readonly updateMember: (member: MemberRow, change: MemberChange) => Query<MemberRow>;
  /** Records the token role, or returns undefined when the row already holds it. */
  readonly setTokenRole: (
    memberId: string,
    tokenRole: "admin" | "member",
  ) => Query<MemberRow | undefined>;
  /** Gives a member who has no username the one given; false when they already have one. */
  readonly setUsername: (memberId: string, username: string) => Query<boolean>;
  /** Revokes the pending invites a member issued for other people, and returns them. */
  readonly revokeIssuedInvites: (
    member: Pick<Member, "id" | "organisationId">,
  ) => Query<readonly RevokedInvite[]>;
  readonly audit: (row: AuditWrite) => Query<void>;
}

/** The member registration operations a backend provides. */
export interface MemberRegistrationStore {
  readonly signedIn: (account: SignInAccount) => Query<SignedInMember | undefined>;
  readonly transaction: <A, E>(
    work: (edits: MemberEdits) => Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | SqlError | EffectDrizzleQueryError>;
}
