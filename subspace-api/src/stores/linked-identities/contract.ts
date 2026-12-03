import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import type { PrincipalIdentity } from "../../auth";
import type { Caller, confirmCallerWith } from "../../people";
import type { AuditActor, AuditFields } from "../audit/contract";
import type { LinkProvider } from "../member-lookup/lookup";
import type { PeopleLookup } from "../people/contract";
import type {
  MemberIdentityRow,
  ProviderOrganisationClaim,
} from "../provider-organisations/contract";

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

/** The uniqueness an insert of a link ran into: the account is linked already, or the member has one of its provider. */
export type LinkConflict = "account" | "provider";

/** The link an insert wrote, or the uniqueness that refused it. Any other write failure is an error. */
export type LinkInsert =
  | { readonly linked: MemberIdentityRow }
  | { readonly conflict: LinkConflict };

export interface LinkValues {
  readonly organisationId: string;
  readonly userId: string;
  readonly provider: LinkProvider;
  readonly externalOrganisation: string;
  readonly subject: string;
}

/** The provider organisation a link names, as an unlink reads it before taking its locks. */
export type LinkTarget = Pick<MemberIdentityRow, "provider" | "externalOrganisation">;

/** The reads a linked-account route makes outside a write. */
export interface LinkReads {
  /** The person a `/members` route names, in the caller's organisation (see `managedPersonWith`). */
  readonly people: PeopleLookup;
  /** One member's links in an organisation, ordered by provider and then ID. */
  readonly linksOf: (
    organisationId: string,
    memberId: string,
  ) => Query<readonly MemberIdentityRow[]>;
}

/**
 * The operations of one write transaction. Each backend's transaction supplies the locks that its
 * claim and caller recheck rely on, and the write lock where it holds one instead.
 */
export interface LinkEdits extends LinkReads {
  readonly claim: (identity: PrincipalIdentity) => Query<ProviderOrganisationClaim>;
  readonly lockProvider: (target: LinkTarget) => Query<void>;
  readonly lockOrganisation: (organisationId: string) => Query<void>;
  readonly confirm: (caller: Caller) => ReturnType<typeof confirmCallerWith>;
  readonly target: (organisationId: string, identityId: string) => Query<LinkTarget | undefined>;
  readonly remove: (
    organisationId: string,
    memberId: string,
    identityId: string,
  ) => Query<MemberIdentityRow | undefined>;
  readonly insert: (values: LinkValues) => Query<LinkInsert>;
  readonly audit: (actor: AuditActor, fields: AuditFields) => Query<void>;
}

export interface LinkedIdentityStore extends LinkReads {
  readonly transaction: <A, E>(
    work: (edits: LinkEdits) => Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | SqlError | EffectDrizzleQueryError>;
}
