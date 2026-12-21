import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import type { Member } from "../../identity";
import type { AgentAdministrationEdits } from "../agent-administration/contract";
import type { CredentialEdits } from "../credential-management/contract";
import type { DecisionWriteStore } from "../decision-writes/contract";
import type { CallerRecheck } from "../people/contract";

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

/** A project a service identity can be confined to: one of the organisation's, not archived. */
export interface ServiceProject {
  readonly id: string;
  readonly initiativeId: string | null;
  readonly archived: boolean;
}

/** The operations of one service identity enrolment, in the transaction its store opened. */
export interface ServiceAgentEdits {
  readonly agents: AgentAdministrationEdits;
  readonly credentials: CredentialEdits;
  /** Whether service identities are enabled, read so that a concurrent `disable` serialises. */
  readonly serviceSwitchOn: () => Query<boolean>;
  /** The enrolling administrator as they stand under the lock. */
  readonly recheck: CallerRecheck;
  /** What decides whether a person can be assigned the project's decisions (`validateAssignee`). */
  readonly assignees: Pick<DecisionWriteStore, "approvals" | "authorisation">;
  readonly project: (
    organisationId: string,
    projectId: string,
  ) => Query<ServiceProject | undefined>;
  readonly confine: (row: {
    readonly organisationId: string;
    readonly userId: string;
    readonly projectId: string;
    readonly assigneeId: string;
    readonly createdById: string;
  }) => Query<void>;
}

export interface ServiceAgentStore {
  /**
   * Runs an enrolment in one transaction. PostgreSQL first takes the organisation's lock;
   * SQLite's `BEGIN IMMEDIATE` already holds the write lock for the whole transaction.
   */
  readonly transaction: <A, E>(
    member: Member,
    work: (tx: ServiceAgentEdits) => Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | SqlError | EffectDrizzleQueryError>;
}
