import type { ParsedCertificate } from "../../agent-keys";
import type { CredentialRow } from "../credential-management/contract";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import type { Member } from "../../identity";
import type { AgentAdministrationEdits } from "../agent-administration/contract";
import type { DecisionWriteStore } from "../decision-writes/contract";
import type { CallerRecheck } from "../people/contract";

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

/** The existing project in which its replacement assignee must be eligible. */
export interface ServiceProject {
  readonly id: string;
  readonly initiativeId: string | null;
  readonly archived: boolean;
}

/** Assignee-only edits, within the transaction opened by the store. */
export interface ServiceAgentEdits {
  readonly agents: AgentAdministrationEdits;
  /** The administrator as they stand under the lock. */
  readonly recheck: CallerRecheck;
  /** What decides whether a person can be assigned the project's decisions (`validateAssignee`). */
  readonly assignees: Pick<DecisionWriteStore, "approvals" | "authorisation">;
  readonly project: (
    organisationId: string,
    projectId: string,
  ) => Query<ServiceProject | undefined>;
  readonly setAssignee: (organisationId: string, userId: string, assigneeId: string) => Query<void>;
}

export interface Confinement {
  readonly organisationId: string;
  readonly userId: string;
  readonly projectId: string;
  readonly assigneeId: string;
  readonly createdById: string;
}

type IssueServiceKey = (
  userId: string,
  certificate: ParsedCertificate,
  label: string | null,
  actor: Member,
) => Effect.Effect<
  CredentialRow,
  | EffectDrizzleQueryError
  | ReturnType<typeof import("../service-switch/refusal").serviceIdentitiesDisabled>
>;

export interface RestorationEdits extends ServiceAgentEdits {
  readonly reissue: IssueServiceKey;
}

export interface EnrolmentEdits extends ServiceAgentEdits {
  readonly confine: (row: Confinement) => Query<unknown>;
  readonly issue: IssueServiceKey;
}

export interface Restoration {
  agentId: string;
  projectId: string;
  version: number;
  certificate: string;
  label?: string;
}

type Enrolled = ReturnType<typeof import("./policy").enrolLocked>;
type Restored = ReturnType<typeof import("./policy").restoreLocked>;

export interface ServiceAgentStore {
  readonly restoreServiceAgent: (
    member: import("../../people").Caller,
    payload: Restoration,
  ) => Effect.Effect<
    Effect.Success<Restored>,
    Effect.Error<Restored> | SqlError | EffectDrizzleQueryError
  >;

  readonly enrolServiceAgent: (
    member: import("../../people").Caller,
    payload: import("./policy").ServiceEnrolment,
  ) => Effect.Effect<
    Effect.Success<Enrolled>,
    Effect.Error<Enrolled> | SqlError | EffectDrizzleQueryError
  >;

  /**
   * Runs a change to an existing service identity that neither activates it nor gives it a key,
   * such as its assignee's replacement, under the organisation's lock alone, as agent
   * administration's `transaction` does (`organisationTransaction`).
   */
  readonly transaction: <A, E>(
    member: Member,
    work: (tx: ServiceAgentEdits) => Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | SqlError | EffectDrizzleQueryError>;
}
