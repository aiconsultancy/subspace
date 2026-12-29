import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { Member } from "../../identity";
import type { InitiativePolicy } from "../initiative-access/policy";

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

/** The identifiers one event payload names, grouped by the kind of record each one is. */
export type WorkReferenceRequest = {
  readonly projects: readonly string[];
  readonly issues: readonly string[];
  readonly documents: readonly string[];
  readonly decisions: readonly string[];
  readonly states: readonly string[];
  readonly cycles: readonly string[];
  readonly milestones: readonly string[];
  readonly repositories: readonly string[];
  readonly eventProjects: readonly string[];
};

/** The requested records the caller's scope shows. Repositories are kept with the project that maps them. */
export type VisibleWorkReferences = {
  readonly projects: readonly string[];
  readonly issues: readonly string[];
  readonly documents: readonly string[];
  readonly decisions: readonly string[];
  readonly states: readonly string[];
  readonly cycles: readonly string[];
  readonly milestones: readonly string[];
  readonly repositories: readonly { readonly name: string; readonly projectId: string }[];
};

export type WorkReferenceStore = {
  readonly visible: (
    member: Pick<Member, "organisationId">,
    policy: InitiativePolicy,
    request: WorkReferenceRequest,
  ) => Query<VisibleWorkReferences>;
};
