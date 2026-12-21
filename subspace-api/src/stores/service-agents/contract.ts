import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import type { AgentAdministrationEdits } from "../agent-administration/contract";
import type { CredentialEdits } from "../credential-management/contract";

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

/** A project a service identity can be confined to: one of the organisation's, not archived. */
export interface ServiceProject {
  readonly id: string;
  readonly archived: boolean;
}

/** The operations of one service identity enrolment, in the transaction its store opened. */
export interface ServiceAgentEdits {
  readonly agents: AgentAdministrationEdits;
  readonly credentials: CredentialEdits;
  readonly project: (
    organisationId: string,
    projectId: string,
  ) => Query<ServiceProject | undefined>;
  /** Whether the user is an active person of the organisation, who can be assigned decisions. */
  readonly activePerson: (organisationId: string, userId: string) => Query<boolean>;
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
    organisationId: string,
    work: (tx: ServiceAgentEdits) => Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | SqlError | EffectDrizzleQueryError>;
}
