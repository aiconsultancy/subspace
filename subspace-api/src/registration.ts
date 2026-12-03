import { Effect } from "effect";
import { type PrincipalIdentity, type VerifiedIdentity } from "./auth";
import { onBackend } from "./db/selected";
import { type Member } from "./identity";
import type { MemberRegistrationStore } from "./stores/member-registration/contract";
import * as registrationPolicy from "./stores/member-registration/policy";
import type { Profile, SignInPolicy } from "./stores/member-registration/policy";
import { memberRegistrationPostgres } from "./stores/member-registration/postgres";
import { memberRegistrationSqlite } from "./stores/member-registration/sqlite";

export {
  profileFromClaims,
  type Profile,
  type SignInPolicy,
} from "./stores/member-registration/policy";

/** Runs a registration decision on the selected database's registration store. */
const withStore = <A, E>(decide: (store: MemberRegistrationStore) => Effect.Effect<A, E>) =>
  onBackend({
    postgres: (db) => decide(memberRegistrationPostgres(db)),
    sqlite: (db, publish) => decide(memberRegistrationSqlite(db, publish)),
  });

/**
 * The member a verified sign-in acts as, registering an unknown person when the policy allows it,
 * with the decision order and role ceilings of `stores/member-registration/policy.ts`.
 */
export const signedInMember = (identity: VerifiedIdentity, signIn: SignInPolicy) =>
  withStore((store) => registrationPolicy.signedInMember(store, identity, signIn));

/**
 * Records the role a person's Entra token gives them, writing and auditing only when it changes,
 * and revoking the invites they issued for others when it is no longer administrator.
 */
export const applyTokenRole = (member: Member, tokenRole: "admin" | "member") =>
  withStore((store) => registrationPolicy.applyTokenRole(store, member, tokenRole));

/**
 * Saves a person's membership from the membership command. See
 * `stores/member-registration/policy.ts`.
 */
export const provisionMember = (
  identity: PrincipalIdentity,
  profile: Profile,
  role: Member["role"],
  active = true,
  reserved: ReadonlySet<string> = new Set(),
) =>
  withStore((store) =>
    registrationPolicy.provisionMember(store, identity, profile, role, active, reserved),
  );
