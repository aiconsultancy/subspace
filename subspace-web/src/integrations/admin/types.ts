/** Administration types, picked from the generated API schema. */
import type { components, operations } from "@/lib/api/generated/schema.d.ts";

/** One initiative as `GET /api/v1/initiatives` lists it. */
export type Initiative = components["schemas"]["Initiative"];

/** One page of an initiative's roster. */
export type RosterPage =
  operations["initiatives.listInitiativeMembers"]["responses"][200]["content"]["application/json"];

/** A person with a role set directly on an initiative. */
export type RosterMember = RosterPage["items"][number];

/** The two roles a membership can give. */
export type MembershipRole = RosterMember["role"];

/** The answer to setting or removing a membership. */
export type MemberWrite =
  operations["initiatives.setInitiativeMember"]["responses"][200]["content"]["application/json"];

/** A row of `GET /users?view=initiativeAccess` (or of the plain list). */
export type PersonRow = components["schemas"]["UserChoice"];

/** An initiative as the access rule needs it. */
export interface InitiativeName {
  readonly id: string;
  readonly name: string;
  /** The initiative above it; null at the top. */
  readonly parentId: string | null;
}

/** An initiative as the administration pages use it. */
export type AdminInitiative = InitiativeName &
  Pick<Initiative, "ownerId" | "ownerName">;

/** An initiative's whole roster at one version. */
export interface Roster {
  readonly initiativeId: string;
  readonly ownerId: string;
  readonly version: number;
  readonly members: readonly RosterMember[];
}
