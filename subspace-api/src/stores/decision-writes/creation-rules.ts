import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import { approvalTarget } from "../../decision-choices";
import type { Member, ServiceGrant } from "../../identity";
import { confirmStanding } from "../../people";
import { problem } from "../../problems";
import type { CallerRecheck } from "../people/contract";
import type { DecisionWriteStore } from "./contract";
import type { NewDecisionInput } from "./creation";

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

/** What a caller may put in a new decision, and who made it. */
export interface CreationRules<E = Failure> {
  /** Refuses, in the write transaction and before any write, what the caller may not create. */
  readonly admit: (input: NewDecisionInput) => Effect.Effect<void, E>;
  readonly maker: (input: NewDecisionInput) => Effect.Effect<Provenance, E>;
  readonly assignee: (requested: NewDecisionInput["assigneeId"]) => WantedAssignee;
}

/** Fields that answer, link, supersede or attribute a decision, none of them a service's to set. */
const notProposalFields = [
  "chatAnswerWindowMinutes",
  "issueIds",
  "primaryIssueId",
  "supersedesId",
  "madeByUserId",
  "evidenceKind",
  "evidenceReference",
  "evidenceExcerpt",
] as const satisfies readonly (keyof NewDecisionInput)[];

/** A service identity's membership and key credential as they stand under the write lock. */
export const confirmService = (recheck: CallerRecheck, member: Member) =>
  Effect.asVoid(confirmStanding(recheck, member));

const given = (value: unknown) =>
  value !== undefined && value !== null && !(Array.isArray(value) && value.length === 0);

/**
 * A service identity's rules (`service-identity.ts`): it proposes decisions of its own in its own
 * project, assigned to its configured assignee, and nothing else. It cannot accept or reject a
 * decision, supersede one, request a document or design approval, link issues, open a chat answer
 * window or name anyone else as the maker. Its credential and membership are read again under the
 * write lock, so a revocation or deactivation that committed first refuses the write.
 */
export function serviceProposalRules(
  store: Pick<DecisionWriteStore, "recheck">,
  member: Member,
  service: ServiceGrant,
): CreationRules {
  return {
    admit: (input) =>
      Effect.gen(function* () {
        yield* confirmService(store.recheck, member);
        if (input.projectId.toLowerCase() !== service.projectId.toLowerCase())
          return yield* Effect.fail(problem(404, "Project not found."));
        if ((input.status ?? "proposed") !== "proposed")
          return yield* Effect.fail(problem(403, "A service identity may only propose decisions."));
        const refused = notProposalFields.filter((field) => given(input[field]));
        if (refused.length)
          return yield* Effect.fail(
            problem(403, `A service identity's proposal cannot set ${refused.join(", ")}.`),
          );
        if (approvalTarget(input.choices))
          return yield* Effect.fail(
            problem(403, "A service identity cannot request a document or design approval."),
          );
        if (input.assigneeId && input.assigneeId.toLowerCase() !== service.assigneeId.toLowerCase())
          return yield* Effect.fail(
            problem(400, "A service identity's decisions are assigned to its configured assignee."),
          );
      }),
    maker: (input) =>
      Effect.gen(function* () {
        const rank = member.agentRank!;
        if (
          input.madeByType === "human" ||
          (input.madeByAgentRank && input.madeByAgentRank !== rank) ||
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
          madeByAgentRank: rank,
          madeByAgentModel: input.madeByAgentModel ?? member.agentModel!,
        };
      }),
    assignee: () => ({ requested: undefined, fallback: service.assigneeId }),
  };
}
