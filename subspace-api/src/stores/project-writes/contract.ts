import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { Member } from "../../identity";
import type { ReviewRequirementsInput } from "../../model-review-policy";
import type { problem } from "../../problems";
import type { initiatives, projects, states, users } from "../../schema";
import type { ProjectLookup } from "../project-lookup/lookup";

export type ProjectRow = typeof projects.$inferSelect;
export type ProjectInsert = typeof projects.$inferInsert;
/** The columns one change sets. A column left `undefined` keeps its stored value. */
export type ProjectChanges = Partial<ProjectInsert>;
export type ProjectStateInsert = typeof states.$inferInsert;
export type InitiativeRow = typeof initiatives.$inferSelect;
/** A user as either backend returns them. */
export type LeadRow = typeof users.$inferSelect;
export type ProjectProblem = ReturnType<typeof problem>;

type Query<A, E = never> = Effect.Effect<A, EffectDrizzleQueryError | E>;

/**
 * The reads and writes one project change makes in one transaction. The caller holds the write
 * lock for the whole change: PostgreSQL's row locks, or SQLite's BEGIN IMMEDIATE.
 */
export type ProjectWriteStore = {
  readonly readProject: (member: Member, reference: string) => Query<ProjectLookup, ProjectProblem>;
  readonly requireProjectWrite: (
    member: Member,
    reference: string,
  ) => Query<ProjectLookup & { actor: Member }, ProjectProblem>;
  /** An active human member of the organisation, who may lead a project. */
  readonly activeLead: (organisationId: string, leadId: string) => Query<LeadRow | undefined>;
  readonly isActiveLead: (organisationId: string, leadId: string) => Query<boolean>;
  readonly initiative: (organisationId: string, id: string) => Query<InitiativeRow | undefined>;
  /** Locks the organisation's issue writes for the rest of the transaction. */
  readonly lockIssues: (organisationId: string) => Query<void>;
  readonly requireScopedAdmin: (member: Member) => Query<void, ProjectProblem>;
  readonly validateHumanApprovalTypes: (
    member: Member,
    input: readonly string[],
    previous?: readonly string[],
  ) => Query<string[], ProjectProblem>;
  readonly validateApprovalApprovers: (
    member: Member,
    initiativeId: string | null,
    input: Readonly<Record<string, string>>,
    enabled: ReadonlySet<string>,
  ) => Query<Record<string, string>, ProjectProblem>;
  readonly insertProject: (fields: ProjectInsert) => Query<ProjectRow | undefined>;
  readonly insertStates: (rows: readonly ProjectStateInsert[]) => Query<void>;
  readonly writeReviewRequirements: (
    member: Member,
    projectId: string,
    version: number,
    input: typeof ReviewRequirementsInput.Type,
  ) => Query<unknown>;
  /** Sets the changes and bumps the version, only while the stored version is `version`. */
  readonly updateProject: (
    organisationId: string,
    projectId: string,
    version: number,
    changes: ProjectChanges,
  ) => Query<ProjectRow | undefined>;
  readonly assignProject: (
    organisationId: string,
    projectId: string,
    version: number,
    initiativeId: string | null,
  ) => Query<ProjectRow | undefined>;
  /** Clears readiness on issues that no longer meet the project's approval rules. */
  readonly reconcileReadiness: (member: Member, project: ProjectRow) => Query<void, ProjectProblem>;
};
