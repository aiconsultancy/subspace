/**
 * What a sample decision holds, and the helpers that build one, for the
 * decision fixtures of every project.
 */
import { issueIdOf, issueSeeds } from "./issues.ts";
import { people } from "./people.ts";

import type {
  ApprovalProgress,
  ChatAnswerSource,
  DecisionChoices,
  DecisionDetail,
  DecisionStatus,
  EvidenceKind,
} from "@/integrations/decisions/types.ts";

/** A linked issue, with what the scope rules and assignment need. */
export interface FixtureLink {
  readonly id: string;
  readonly identifier: string;
  readonly title: string;
  readonly ownerId: string | null;
}

export interface FixtureRevision {
  readonly number: number;
  readonly savedAt: string;
  readonly savedById: string;
  readonly changedFields: readonly string[];
}

export interface FixtureDecision {
  readonly id: string;
  readonly identifier: string;
  readonly projectKey: string;
  readonly title: string;
  readonly status: DecisionStatus;
  readonly decidedOn: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly decision: string;
  readonly why: string;
  readonly context: string;
  readonly alternatives: string;
  readonly implications: string;
  readonly choices: DecisionChoices | null;
  /** An approval's reviewer rule and votes, when the project sets one. */
  readonly approvalProgress: ApprovalProgress | null;
  readonly selectedOptionId: string | null;
  readonly customAnswer?: string | null;
  readonly answerChanges?: DecisionDetail["answerChanges"];
  readonly answerNotes: string | null;
  readonly chatAnswerSource: ChatAnswerSource | null;
  readonly answeredAt: string | null;
  readonly answeredById: string | null;
  readonly withdrawalReason: string | null;
  readonly madeByType: "human" | "agent";
  readonly madeById: string | null;
  readonly agentRank: "rearAdmiral" | "captain" | "crew" | null;
  readonly agentModel: string | null;
  readonly evidenceKind: EvidenceKind | null;
  readonly evidenceReference: string | null;
  readonly evidenceExcerpt: string | null;
  readonly recordedById: string;
  readonly assigneeId: string | null;
  readonly primaryIssueId: string | null;
  readonly requiredApproverId: string | null;
  readonly supersedesId: string | null;
  readonly supersededById: string | null;
  readonly links: readonly FixtureLink[];
  readonly tags: readonly string[];
  readonly version: number;
  readonly revisions: readonly FixtureRevision[];
}

/** Fixture IDs: decisions 4xx. */
export function uuid(block: number, sequence: number) {
  return `00000000-0000-4000-8000-000000${String(block)}${String(sequence).padStart(3, "0")}`;
}

export function decisionId(sequence: number) {
  return uuid(4, sequence);
}

/** A linked issue as the issue fixtures have it, so its key, title and owner agree. */
export function link(key: string): FixtureLink {
  const seed = issueSeeds.find((issue) => issue.key === key);
  const owner = seed?.owner === undefined ? "ada" : seed.owner;

  return {
    id: issueIdOf(key),
    identifier: key,
    title: seed?.title ?? key,
    ownerId: owner === null ? null : people[owner].id,
  };
}

export function logged(at: string, by: string): FixtureRevision {
  return { number: 1, savedAt: at, savedById: by, changedFields: ["created"] };
}

export function revised(
  number: number,
  at: string,
  by: string,
  changedFields: readonly string[],
): FixtureRevision {
  return { number, savedAt: at, savedById: by, changedFields };
}

/**
 * Who made the decision once it has an answer. Like the API, whoever picks an
 * option or writes their own answer becomes its maker, in place of the agent
 * that asked. Changing the answer later does not.
 */
function makerOf(revisions: readonly FixtureRevision[]) {
  const answer = revisions.find(({ changedFields }) =>
    changedFields.includes("madeBy"),
  );

  return (
    answer && {
      madeByType: "human" as const,
      madeById: answer.savedById,
      agentRank: null,
      agentModel: null,
    }
  );
}

/** What a sample decision must say; the rest has defaults. */
export type DecisionSpec = Pick<
  FixtureDecision,
  "identifier" | "projectKey" | "title" | "status" | "decidedOn" | "decision"
> &
  Partial<FixtureDecision> & { readonly sequence: number };

export function decision(spec: DecisionSpec): FixtureDecision {
  const createdAt = spec.createdAt ?? `${spec.decidedOn}T10:00:00Z`;
  const recordedById = spec.recordedById ?? spec.madeById ?? people.ada.id;
  const revisions = spec.revisions ?? [logged(createdAt, recordedById)];
  const last = revisions.at(-1);

  return {
    id: decisionId(spec.sequence),
    createdAt,
    updatedAt: last?.savedAt ?? createdAt,
    why: "",
    context: "",
    alternatives: "",
    implications: "",
    choices: null,
    approvalProgress: null,
    selectedOptionId: null,
    answerNotes: null,
    chatAnswerSource: null,
    answeredAt: null,
    answeredById: null,
    withdrawalReason: null,
    madeByType: "human",
    madeById: people.ada.id,
    agentRank: null,
    agentModel: null,
    evidenceKind: "meeting",
    evidenceReference: "Weekly platform review",
    evidenceExcerpt: null,
    recordedById,
    assigneeId: null,
    primaryIssueId: null,
    requiredApproverId: null,
    supersedesId: null,
    supersededById: null,
    links: [],
    tags: [],
    revisions,
    version: revisions.length,
    ...spec,
    ...makerOf(revisions),
  };
}

export function agentMade(id: string, rank: "captain" | "crew") {
  return {
    madeByType: "agent",
    madeById: id,
    recordedById: id,
    agentRank: rank,
    agentModel: "example-model-2",
    evidenceKind: null,
    evidenceReference: null,
  } as const;
}
