import { sql } from "drizzle-orm";
import { Context, Effect, Schema } from "effect";
import { type PrincipalIdentity } from "./auth";
import { type Config } from "./config";
import { type Database } from "./db";
import { onBackend } from "./db/selected";
import { pairingInvites, users } from "./schema";
import { localMemberPostgres } from "./stores/dev-bootstrap/postgres";
import { localMemberSqlite } from "./stores/dev-bootstrap/sqlite";
import { keyOnlySubjectPrefix, pairedSubjectPrefix } from "./stores/member-lookup/lookup";
import { findSignedInMemberPostgres } from "./stores/member-lookup/postgres";
import { findSignedInMemberSqlite } from "./stores/member-lookup/sqlite";
import { issuedPendingInvites } from "./stores/pairing-invite-ops/query";
import { type NameSource } from "./usernames";

export {
  isKeyOnlySubject,
  isLinkProvider,
  linkProviders,
  pairedSubjectPrefix,
} from "./stores/member-lookup/lookup";
export type { LinkProvider } from "./stores/member-lookup/lookup";

export const AgentRank = Schema.Literals(["rearAdmiral", "captain", "crew"]);
export const memberKind = (member: { agentRank: string | null }) =>
  member.agentRank ? ("agent" as const) : ("human" as const);
export type Member = typeof users.$inferSelect &
  Partial<RequestRoleSource> & {
    activityAt?: Date;
    source?: "rest" | "mcp";
    relayedCrew?: { name: string; model: string } | null;
    keyCredential?: KeyCredentialUse;
    rearAdmiralDocumentWrites?: boolean;
    /** What confines a service identity signed in with its key; absent for every other member. */
    service?: ServiceGrant;
  };
/**
 * A service identity's confinement (`service-identity.ts`): the one project whose decisions it
 * may propose, read and comment on, and the person its proposals are assigned to.
 */
export interface ServiceGrant {
  readonly projectId: string;
  readonly assigneeId: string;
  /** The administrator who enrolled it, who takes its proposals if the assignee no longer can. */
  readonly enrolledById: string;
}
/**
 * The key credential an agent or device token was signed with, when the caller signed in that way.
 */
export interface KeyCredentialUse {
  readonly id: string;
  readonly scopes: readonly ("api" | "irc" | "decisions")[];
}
/** Whether a member administers their organisation: a person with the admin role, never an agent. */
export const isAdministrator = (member: Pick<Member, "role" | "agentRank">) =>
  member.role === "admin" && !member.agentRank;

/**
 * Where a signed-in request's role comes from, decided once at sign-in from how it signed in, and
 * applied again by `requestRole` whenever the caller's row is read again under a lock:
 * - `token`: a person's own Entra token with ENTRA_ADMIN_ROLE configured, whose role sign-in
 *   records in `tokenRole`. A request that signed in this way also carries the role its own token
 *   granted (`tokenGrant`), which caps it when its row is read again (`requestRole`): another
 *   sign-in recording the app role meanwhile never lends it to a token without it;
 * - `lowerOfBoth`: any other sign-in, such as a paired device or a linked account, while
 *   ENTRA_ADMIN_ROLE is configured: the provisioned role, but never above a recorded token role,
 *   so a person whom the provider no longer makes an administrator is not one by another route;
 * - `provisioned`: any sign-in without ENTRA_ADMIN_ROLE, which uses the provisioned role.
 */
export type RoleSource = "token" | "lowerOfBoth" | "provisioned";

/** Both token-backed request sources are selected only while the app role is configured. */
export const usesTokenRoles = (member: Pick<Member, "roleSource">) =>
  member.roleSource === "token" || member.roleSource === "lowerOfBoth";

/**
 * A member's role from `source`, as their row records it: see `RoleSource`. For a request, which
 * also has its own token's grant, use `requestRole`.
 */
export const effectiveRole = (
  member: Pick<Member, "role" | "tokenRole">,
  source: RoleSource,
): Member["role"] => {
  if (source === "token") return member.tokenRole ?? "member";
  if (source === "lowerOfBoth" && member.tokenRole === "member") return "member";
  return member.role;
};

/**
 * The role source of every sign-in but a person's own Entra token, such as a paired device's or a
 * linked account's, given the deployment's ENTRA_ADMIN_ROLE: see `RoleSource`.
 */
export const otherSignInRoleSource = (policy: {
  readonly entraAdminRole: string | null;
}): RoleSource => (policy.entraAdminRole === null ? "provisioned" : "lowerOfBoth");

/**
 * Where the administrator role came from that let a member invite another person, as an invite
 * records it (`pairing_invites.issuer_authority`): their own Entra token's app role, or the
 * provisioned role. Redemption checks that the issuer still holds the role from there.
 */
export type IssuerAuthority = "entraAppRole" | "provisioned";

/**
 * The authority an administrator's invite records, from the source the request signed in with
 * and the issuer's provisioned role read under the lock: the provisioned role whenever it makes
 * them an administrator, even if their token's app role does too, so that removing
 * ENTRA_ADMIN_ROLE leaves their invites working, as it leaves their role.
 */
export const issuerAuthorityOf = (
  source: RoleSource,
  provisionedRole: Member["role"],
): IssuerAuthority =>
  source === "token" && provisionedRole !== "admin" ? "entraAppRole" : "provisioned";

/**
 * The role source redemption applies to an invite's issuer for the authority it records, under
 * the deployment's ENTRA_ADMIN_ROLE as it is now, or null once that authority no longer exists:
 * the app role with the setting removed. An invite recorded before the column, with none, is
 * judged as the provisioned role is. Never above what the issuer's own sign-in from that source
 * gives them now, and with the provisioned role never above their recorded token role.
 */
export const issuerRoleSource = (
  authority: IssuerAuthority | null,
  entraAdminRole: string | null,
): RoleSource | null =>
  authority === "entraAppRole"
    ? entraAdminRole === null
      ? null
      : "token"
    : otherSignInRoleSource({ entraAdminRole });

/** How a request signed in, for its role: see `RoleSource`. */
export interface RequestRoleSource {
  readonly roleSource: RoleSource;
  /**
   * For the `token` source, the role the request's own verified Entra token granted; null for
   * every other source. Never read back from the member's row, which another sign-in can change.
   */
  readonly tokenGrant: Member["role"] | null;
}

/**
 * A signed-in request's role from `member`'s row as it stands, at sign-in or read again under a
 * lock: `effectiveRole` from the source it signed in with and, for its own Entra token, never
 * above what that token granted. So a recorded withdrawal of the app role applies at once, and a
 * recorded grant by another sign-in does not lift a request whose token lacked it. A `token`
 * request without a grant acts as a member.
 */
export const requestRole = (
  member: Pick<Member, "role" | "tokenRole">,
  request: RequestRoleSource,
): Member["role"] => {
  const role = effectiveRole(member, request.roleSource);
  return request.roleSource === "token" && request.tokenGrant !== "admin" ? "member" : role;
};

/**
 * The member as a request that signed in from `source` acts: with its role (`requestRole`), and
 * for the `token` source the role its own token granted, `tokenGrant`.
 */
export const signedInAs = <M extends Member>(
  member: M,
  source: RoleSource,
  tokenGrant: Member["role"] | null = null,
) => {
  const request = { roleSource: source, tokenGrant: source === "token" ? tokenGrant : null };
  return { ...member, ...request, role: requestRole(member, request) };
};

export class CurrentMember extends Context.Service<
  CurrentMember,
  Member & RequestRoleSource & { tokenExpiresAt: number }
>()("subspace/CurrentMember") {}

/**
 * An agent created by enrolment, and a person created to pair their devices, have no account with
 * an identity provider. Their subject is one of these prefixes and their own user ID, which no
 * provider issues, and a provider's token is never matched to such a subject: they sign in only
 * with their key credentials.
 */
export const keyOnlySubject = (userId: string) => `${keyOnlySubjectPrefix}${userId}`;
export const pairedSubject = (userId: string) => `${pairedSubjectPrefix}${userId}`;

/**
 * The member a provider account signs in as, and whether it is through a linked account: first
 * the member registered under the account's subject in the provider organisation's own Subspace
 * organisation, then the member that linked the account (see `linked-identities.ts`). Linking
 * refuses an account that a member is registered under, so at most one of the two matches.
 */
export const findSignedInMember = (identity: PrincipalIdentity) =>
  onBackend({
    postgres: (db) => findSignedInMemberPostgres(db, identity),
    sqlite: ({ db }) => findSignedInMemberSqlite(db, identity),
  });

/** The member a provider account signs in as, registered or through a linked account. */
export const findMember = (identity: PrincipalIdentity) =>
  Effect.map(findSignedInMember(identity), (found) => found?.member);

type Db = (typeof Database)["Service"];

/**
 * Revokes the pending pairing invites a member issued for other people, once the member may no
 * longer issue them: deactivated, or no longer an administrator. Their invites for their own
 * devices stay. Returns the revoked invites, for the caller to audit with `issuerInviteRevoked`.
 */
export const revokeIssuedInvites = (tx: Db, member: Pick<Member, "id" | "organisationId">) =>
  tx
    .update(pairingInvites)
    .set({ revokedAt: new Date() })
    .where(issuedPendingInvites(pairingInvites, member, sql`clock_timestamp()`))
    .returning({ id: pairingInvites.id, userId: pairingInvites.userId });

/** The audit fields of an invite revoked by `revokeIssuedInvites`. */
export const issuerInviteRevoked = (invite: { id: string; userId: string }, issuerId: string) => ({
  action: "pairingInviteRevoked",
  entityType: "PairingInvite",
  entityId: invite.id,
  summary:
    "Revoked a pending pairing invite: the member who issued it was deactivated or is no longer an administrator.",
  changes: { memberId: invite.userId, issuerId },
});

/**
 * The development sign-in member for an e-mail and organisation, created on first sign-in. A new
 * member's username comes from `usernameFrom`, by default the display name and the e-mail.
 */
export const localMember = (
  email: string,
  displayName: string,
  externalId: string,
  dev: NonNullable<Config["dev"]>,
  reserved: ReadonlySet<string> = new Set(),
  usernameFrom: NameSource = { name: displayName, email },
) => {
  const sign = { email, displayName, externalId, dev, reserved, usernameFrom };
  return onBackend({
    postgres: (db) => localMemberPostgres(db, sign),
    sqlite: (activity) => localMemberSqlite(activity, sign),
  });
};

export const publicProfile = (member: Member) => ({
  role: isAdministrator(member) ? ("admin" as const) : ("member" as const),
  roleSource: member.roleSource ?? "provisioned",
  userId: member.id,
  kind: memberKind(member),
  displayName: member.displayName,
  email: member.email,
  username: member.username,
  agentName: member.agentRank ? member.displayName : null,
  agentRank: member.agentRank,
  fleet: member.agentFleet,
  ship: member.agentShip,
  fleetId: member.agentFleetId,
  shipId: member.agentShipId,
  isAdmin: isAdministrator(member),
});
