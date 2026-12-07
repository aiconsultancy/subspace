import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { Member } from "../../identity";
import type { problem } from "../../problems";
import type { InitiativePolicy } from "../initiative-access/policy";
import type { ProjectLookup } from "../project-lookup/lookup";

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;
type ProblemError = ReturnType<typeof problem>;

/**
 * The initiative checks that decide which projects a caller reads and writes. Each backend binds
 * them to its own transaction: PostgreSQL's organisation row lock, or SQLite's BEGIN IMMEDIATE.
 */
export type ProjectAccess = {
  /** The caller's scoped initiative policy, or `null` where the caller sees every project. */
  readonly scopedPolicy: (
    member: Member,
  ) => Effect.Effect<InitiativePolicy | null, EffectDrizzleQueryError | ProblemError>;
  /** Re-reads the actor under the write lock and requires Contributor access to the project. */
  readonly requireProjectWrite: (
    member: Member,
    project: { readonly id: string; readonly initiativeId: string | null },
  ) => Effect.Effect<Member, EffectDrizzleQueryError | ProblemError>;
};

/** A project lookup, filtered to the caller's initiative policy when one is given. */
export type ProjectReads = ProjectAccess & {
  readonly projectLookup: (
    organisationId: string,
    reference: string,
    policy: InitiativePolicy | null,
  ) => Query<ProjectLookup | null>;
};
