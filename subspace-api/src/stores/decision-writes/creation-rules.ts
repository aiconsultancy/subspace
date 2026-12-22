import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import { approvalTarget } from "../../decision-choices";
import type { Member, ServiceGrant } from "../../identity";
import { confirmStanding } from "../../people";
import { isProblem, problem, problemTypes, typedProblem } from "../../problems";
import type { DecisionWriteStore, NewDecisionInput, ProjectRow } from "./contract";
import { validateAssignee } from "./proposal-routing";

/** Who made a new decision, as `createDecisionWith` records it. */
export interface Provenance {
  readonly madeByType: "human" | "agent";
  readonly madeByUserId: string | null;
  readonly madeByAgentName?: string;
  readonly madeByAgentRank?: NonNullable<Member["agentRank"]>;
  readonly madeByAgentModel?: string;
}

/** The assignee a caller names, and the one its proposal gets when no linked issue's owner does. */
export interface WantedAssignee {
  readonly requested: string | null | undefined;
  readonly fallback?: string;
}

type Failure = ReturnType<typeof problem> | EffectDrizzleQueryError;
type Project = Pick<ProjectRow, "id" | "initiativeId">;

/** What a caller may put in a new decision, who made it and who it is assigned to. */
export interface CreationRules {
  /** Refuses, in the write transaction and before any write, what the caller may not create. */
  readonly admit: (input: NewDecisionInput) => Effect.Effect<void, Failure>;
  readonly maker: (input: NewDecisionInput) => Effect.Effect<Provenance, Failure>;
  readonly assignee: (
    requested: NewDecisionInput["assigneeId"],
    project: Project,
  ) => Effect.Effect<WantedAssignee, Failure>;
}

/**
 * Every field of a new decision, as a service identity may give it: `free`, `checked` by its
 * rules below, or `refused`. A field added to `NewDecision` does not compile until it is placed
 * here, so none is open to a service identity by default.
 */
const serviceFields: { readonly [K in keyof NewDecisionInput]-?: "free" | "checked" | "refused" } =
  {
    projectId: "checked",
    title: "free",
    decidedOn: "free",
    decision: "free",
    context: "free",
    why: "free",
    implications: "free",
    alternatives: "free",
    tags: "free",
    choices: "checked",
    status: "checked",
    assigneeId: "checked",
    madeByType: "checked",
    madeByAgentName: "checked",
    madeByAgentRank: "checked",
    madeByAgentModel: "free",
    chatAnswerWindowMinutes: "refused",
    issueIds: "refused",
    primaryIssueId: "refused",
    supersedesId: "refused",
    madeByUserId: "refused",
    evidenceKind: "refused",
    evidenceReference: "refused",
    evidenceExcerpt: "refused",
  };
const refusedFields = (Object.keys(serviceFields) as (keyof NewDecisionInput)[]).filter(
  (field) => serviceFields[field] === "refused",
);

const given = (value: unknown) =>
  value !== undefined && value !== null && !(Array.isArray(value) && value.length === 0);

type RulesStore = Pick<DecisionWriteStore, "recheck" | "approvals" | "authorisation">;

/**
 * A service identity's rules as it stands under the write lock: run after the lock is taken, it
 * reads the caller's standing and its confinement again, so a revocation or deactivation that
 * committed first refuses the write (403), and an assignee an administrator replaced since sign-in
 * is the one the proposal routes to. The grant read at sign-in is never used by a write.
 */
export const serviceRulesUnderLock = (store: RulesStore, member: Member) =>
  Effect.gen(function* () {
    yield* confirmStanding(store.recheck, member);
    const grant = yield* store.recheck.serviceGrant(member.organisationId, member.id);
    if (!grant)
      return yield* Effect.fail(problem(403, "This service identity is no longer enrolled."));
    return serviceProposalRules(store, member, grant);
  });

/**
 * A service identity's rules (`service-identity.ts`), for its grant as read under the write lock
 * (`serviceRulesUnderLock`): it proposes decisions of its own in its own project, assigned to its
 * configured assignee, and nothing else. It cannot accept or reject a decision, supersede one,
 * request a document or design approval, link issues, open a chat answer window or name anyone else
 * as the maker.
 */
export function serviceProposalRules(
  store: RulesStore,
  member: Member,
  service: ServiceGrant,
): CreationRules {
  /** Whether a person can be assigned the project's decisions, by decision creation's rule. */
  const eligible = (project: Project, person: string) =>
    validateAssignee(store, member, project, person).pipe(
      Effect.as(true),
      Effect.catchIf(isProblem, () => Effect.succeed(false)),
    );
  return {
    admit: (input) =>
      Effect.gen(function* () {
        if (input.projectId.toLowerCase() !== service.projectId.toLowerCase())
          return yield* Effect.fail(problem(404, "Project not found."));
        if ((input.status ?? "proposed") !== "proposed")
          return yield* Effect.fail(problem(403, "A service identity may only propose decisions."));
        const refused = refusedFields.filter((field) => given(input[field]));
        if (refused.length)
          return yield* Effect.fail(
            problem(403, `A service identity's proposal cannot set ${refused.join(", ")}.`),
          );
        if (approvalTarget(input.choices))
          return yield* Effect.fail(
            problem(403, "A service identity cannot request a document or design approval."),
          );
      }),
    maker: (input) =>
      Effect.gen(function* () {
        if (
          input.madeByType === "human" ||
          (input.madeByAgentRank && input.madeByAgentRank !== "crew") ||
          (input.madeByAgentName &&
            input.madeByAgentName.toLowerCase() !== member.displayName.toLowerCase())
        )
          return yield* Effect.fail(
            problem(403, "A service identity records its proposals as its own, by its own name."),
          );
        return {
          madeByType: "agent",
          madeByUserId: member.id,
          madeByAgentName: member.displayName,
          madeByAgentRank: "crew",
          madeByAgentModel: input.madeByAgentModel ?? member.agentModel!,
        };
      }),
    // Its configured assignee, or if they can no longer answer in the project, the administrator
    // who enrolled it; it may name its configured assignee and no one else.
    assignee: (requested, project) =>
      Effect.gen(function* () {
        if (requested && requested.toLowerCase() !== service.assigneeId.toLowerCase())
          return yield* Effect.fail(
            problem(400, "A service identity's decisions are assigned to its configured assignee."),
          );
        for (const person of [service.assigneeId, service.enrolledById])
          if (yield* eligible(project, person)) return { requested: undefined, fallback: person };
        return yield* Effect.fail(
          typedProblem(
            409,
            problemTypes.decisionServiceAssigneeUnavailable,
            "Neither this service identity's assignee nor the administrator who enrolled it can answer in this project. Ask an administrator to replace its assignee.",
          ),
        );
      }),
  };
}
