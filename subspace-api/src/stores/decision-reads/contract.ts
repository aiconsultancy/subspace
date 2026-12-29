import type { AnswerChangeItem } from "./answer-history";
import { Effect } from "effect";
import { approvalTarget } from "../../decision-choices";
import { withQuotedEvidenceNull } from "../../decision-provenance";
import { type Member, memberKind } from "../../identity";
import { cursorAfter, cursorAnchor } from "../../paging";
import { problem, validationProblem } from "../../problems";
import type { decisions, projects } from "../../schema";
import { dateTime, dateTimeOrNull, isUuid } from "../../validation";
import {
  type ApprovalReads,
  approvalProgressWith,
  canAnswerDecisionWith,
  canReadDecisionApproval,
  decisionActionPolicyWith,
  decisionMissingWith,
  canChangeAnswerWith,
  requireDecisionContributor,
  mayReassignDecision,
  mayWithdrawDecision,
  requiredApproverWith,
} from "../decision-access/policy";
import {
  type initiativeAuthorisation,
  type InitiativePolicy,
  waitingForInitiative,
} from "../initiative-access/policy";

// Engine-neutral decision reads. Each backend selects its rows, then these functions map them,
// interpret search and filters, and page revisions, so both return the same response data.

export type DecisionScope = Member;
export type DecisionStatus = DecisionRecord["status"];
export type DecisionMaker = DecisionRecord["madeByType"];

export const decisionNotFound =
  "Decision was not found. Use an identifier or ID returned by list decisions.";
export const decisionIdentifierPattern = /^[Dd]-[0-9]{5,10}-[A-Za-z][A-Za-z0-9]{1,9}$/u;

export type DecisionRecord = typeof decisions.$inferSelect;
type DecisionActor = Pick<Member, "id" | "displayName" | "active" | "agentRank" | "agentIrcNick">;
type DecisionProject = Pick<
  typeof projects.$inferSelect,
  | "id"
  | "key"
  | "name"
  | "archivedAt"
  | "leadId"
  | "initiativeId"
  | "humanApprovalApprovers"
  | "humanApprovalRules"
  | "requiredHumanApprovalTypes"
>;

/** A decision with its project, recorder and maker. `cursorTime` is the position its cursor encodes. */
export type DecisionJoin = {
  readonly decision: DecisionRecord;
  readonly project: DecisionProject;
  readonly actor: DecisionActor;
  readonly maker: DecisionActor | null;
  readonly cursorTime: string;
};

export type DecisionIssueLink = {
  readonly ownerId?: string | null;
  readonly projectId?: string;
  readonly id: string;
  readonly identifier: string;
  readonly title: string;
};
export type DecisionSummaryRow = {
  readonly id: string;
  readonly identifier: string;
  readonly title: string;
  readonly status: DecisionStatus;
};

export type DecisionFilters = {
  readonly issue?: string;
  readonly project?: string;
  readonly projectIds?: readonly string[];
  readonly madeByType?: DecisionMaker;
  readonly assigneeId?: string;
  readonly tag?: string;
  readonly q?: string;
};

export type DecisionListQuery = DecisionFilters & {
  readonly limit?: number;
  readonly cursor?: string;
  readonly status?: readonly DecisionStatus[];
};

export type SearchPlan =
  | { readonly kind: "identifier"; readonly identifier: string }
  | { readonly kind: "prefix"; readonly prefix: string }
  | { readonly kind: "text"; readonly needle: string };

export type DecisionFilterPlan = {
  readonly project?: { readonly id: string } | { readonly key: string };
  readonly projectIds?: readonly string[];
  readonly issue?: { readonly id: string } | { readonly identifier: string };
  readonly madeByType?: DecisionMaker;
  readonly assigneeId?: string;
  readonly tag?: string;
  readonly search?: SearchPlan;
};

export type RevisionRecord = {
  readonly id: string;
  readonly number: number;
  readonly savedAt: Date;
  readonly savedBy: unknown;
  readonly changedFields: readonly string[];
  readonly snapshot: unknown;
};

/** A revision as the store returns it. The HTTP layer decodes `savedBy` before responding. */
export type RevisionItem = {
  readonly id: string;
  readonly number: number;
  readonly savedAt: string;
  readonly changedFields: readonly string[];
  readonly savedBy: unknown;
};

/**
 * The caller's authority over one read: the initiative policy that limits what it returns, and the
 * policy that answers are checked against. In scoped mode, administrators read all projects but
 * still need the action policy to check whether an initiative branch is archived.
 */
export type DecisionAccess = {
  readonly member: DecisionScope;
  readonly authorisation: ReturnType<typeof initiativeAuthorisation>;
  readonly reads: ApprovalReads;
  readonly policy: InitiativePolicy | null;
  readonly actionPolicy: InitiativePolicy | null;
};

export function preloadDecisionListReads<
  R extends ApprovalReads & {
    readonly preloadMembers: (ids: readonly string[]) => Effect.Effect<void, unknown>;
    readonly preloadDocumentTypes: (
      refs: readonly NonNullable<ReturnType<typeof approvalTarget>>["target"][],
    ) => Effect.Effect<void, unknown>;
    readonly preloadPlacements: (initiativeIds: readonly string[]) => Effect.Effect<void, unknown>;
  },
>(reads: R, items: readonly DecisionJoin[]) {
  return Effect.gen(function* () {
    const memberIds: string[] = [];
    const targetRefs: NonNullable<ReturnType<typeof approvalTarget>>["target"][] = [];
    const initiativeIds: string[] = [];
    for (const { decision, project } of items) {
      if (decision.assigneeId) memberIds.push(decision.assigneeId);
      for (const userId of Object.values(project.humanApprovalApprovers)) memberIds.push(userId);
      const approval = approvalTarget(decision.choices);
      if (approval) {
        targetRefs.push(approval.target);
        if (project.initiativeId && decision.status === "proposed" && !project.archivedAt) {
          initiativeIds.push(project.initiativeId);
        }
      }
    }
    if (targetRefs.length) yield* reads.preloadDocumentTypes(targetRefs);
    for (const { decision, project } of items) {
      if (decision.status !== "proposed") continue;
      const progress = yield* approvalProgressWith(reads, decision, project, true);
      if (progress) memberIds.push(...progress.approvers);
    }
    if (memberIds.length) yield* reads.preloadMembers(memberIds);
    if (initiativeIds.length) yield* reads.preloadPlacements(initiativeIds);
  });
}

export function decisionAccessWith<R extends ApprovalReads>(
  member: DecisionScope,
  authorisation: ReturnType<typeof initiativeAuthorisation>,
  reads: R,
) {
  return Effect.gen(function* () {
    const policy = yield* authorisation.scoped(member);
    const actionPolicy = yield* decisionActionPolicyWith(authorisation, member, policy);
    return { member, authorisation, reads, policy, actionPolicy } satisfies DecisionAccess;
  });
}

export function requireNotWaiting(policy: InitiativePolicy | null) {
  return policy?.waiting ? Effect.fail(waitingForInitiative()) : Effect.void;
}

export function decisionMember(actor: Omit<DecisionActor, "agentIrcNick">) {
  return {
    userId: actor.id,
    displayName: actor.displayName,
    available: actor.active,
    kind: memberKind(actor),
  };
}

/** What tells a proposal from a decision logged once already decided. SQLite's flags are 0 or 1. */
export type ProposalSigns = Readonly<
  Record<"hasChoices" | "humanResponseRequired" | "hasAnswerProvenance", boolean | number>
>;

/**
 * When a proposal got its current answer, or null while it has none. Only a proposal has options
 * or asks a person to respond, and only an answer has a provenance. A decision logged once it was
 * already decided has none of these: it returns null, and its `decidedOn` is the day it was made.
 */
export function answeredAt(signs: ProposalSigns, outcomeAt: Date | null) {
  const proposal = signs.hasChoices || signs.humanResponseRequired || signs.hasAnswerProvenance;
  return proposal ? dateTimeOrNull(outcomeAt) : null;
}

export function decisionDto(
  row: DecisionJoin,
  links: readonly DecisionIssueLink[],
  related: ReadonlyMap<string, DecisionSummaryRow>,
  canAnswer: boolean,
  exposeApproval = true,
  requiredApprover: ReturnType<typeof decisionMember> | null = null,
  assignee: ReturnType<typeof decisionMember> | null = null,
  canReassign = false,
  canWithdraw = false,
  canChangeAnswer = false,
) {
  const { decision: record, project, actor } = row;
  const provenance = {
    madeByType: record.madeByType,
    madeByUserId: record.madeByUserId,
    madeByAgentName: record.madeByAgentName,
    madeByAgentModel: record.madeByAgentModel,
    madeByAgentRank: record.madeByAgentRank,
    evidenceKind: record.evidenceKind,
    evidenceReference: record.evidenceReference,
    evidenceExcerpt: record.evidenceExcerpt,
  };
  return {
    id: record.id,
    identifier: record.identifier,
    title: record.title,
    decidedOn: record.decidedOn,
    answeredAt: answeredAt(
      {
        hasChoices: record.choices !== null,
        humanResponseRequired: record.humanResponseRequired,
        hasAnswerProvenance: record.answerProvenance !== null,
      },
      record.acceptedAt ?? record.rejectedAt,
    ),
    status: record.status,
    hasChoices: record.choices !== null,
    requiredApprover,
    requiredApprovers: requiredApprover ? [requiredApprover] : [],
    approvalProgress: exposeApproval ? record.approvalProgress : null,
    canAnswer,
    canChangeAnswer,
    canReassign,
    canWithdraw,
    primaryIssueId: links.some(
      ({ id, projectId }) => id === record.primaryIssueId && projectId === project.id,
    )
      ? record.primaryIssueId
      : null,
    assigneeId: record.assigneeId,
    assignee,
    projectId: project.id,
    projectKey: project.key,
    project: { id: project.id, name: project.name, archived: project.archivedAt !== null },
    supersedesId:
      record.supersedesId && related.has(record.supersedesId) ? record.supersedesId : null,
    supersededById:
      record.supersededById && related.has(record.supersededById) ? record.supersededById : null,
    supersedes: record.supersedesId ? (related.get(record.supersedesId) ?? null) : null,
    supersededBy: record.supersededById ? (related.get(record.supersededById) ?? null) : null,
    issues: {
      items: links
        .slice(0, 50)
        .map(({ id, identifier, title }) => ({ id, identifier, title, decisionId: record.id })),
      count: links.length,
    },
    tags: record.tags,
    ...provenance,
    recordedByUserId: actor.id,
    version: record.version,
    revisionNumber: record.version,
    createdAt: dateTime(record.createdAt),
    updatedAt: dateTime(record.updatedAt),
    decision: record.decision,
    context: record.context,
    why: record.why,
    implications: record.implications,
    alternatives: record.alternatives,
    choices: exposeApproval ? record.choices : null,
    selectedOptionId: exposeApproval ? record.selectedOptionId : null,
    customAnswer: exposeApproval ? record.customAnswer : null,
    answerNotes: exposeApproval ? record.answerNotes : null,
    answerProvenance: exposeApproval ? record.answerProvenance : null,
    chatExpiresAt: dateTimeOrNull(record.chatExpiresAt),
    chatAnswerSource: record.chatAnswerSource,
    recorderIrcAccount: actor.agentIrcNick,
    acceptedAt: dateTimeOrNull(record.acceptedAt),
    rejectedAt: dateTimeOrNull(record.rejectedAt),
    acceptedByUserId: record.acceptedByUserId,
    rejectedByUserId: record.rejectedByUserId,
    withdrawnAt: dateTimeOrNull(record.withdrawnAt ?? null),
    withdrawnByUserId: record.withdrawnByUserId,
    withdrawalReason: exposeApproval ? record.withdrawalReason : null,
    provenance,
    recordedBy: decisionMember(actor),
    madeBy: row.maker ? decisionMember(row.maker) : null,
  };
}

export type DecisionDto = ReturnType<typeof decisionDto>;
export type DecisionDetailDto = DecisionDto & { answerChanges: readonly AnswerChangeItem[] };

export const mayReadAnswerNotes = (
  member: Member,
  decision: Pick<DecisionRecord, "recordedById">,
) => !member.agentRank || mayWithdrawDecision(member, decision);

/** A decision without the person's answer comment, or the evidence quoting it, for a fleet agent. */
const withoutAnswerComment = (decision: DecisionDto): DecisionDto => ({
  ...decision,
  customAnswer: null,
  answerNotes: null,
  answerProvenance: decision.answerProvenance && withQuotedEvidenceNull(decision.answerProvenance),
});

/** The decision as its caller may read it: approval details, the answer and the approver it names. */
export function decisionViewWith(
  access: DecisionAccess,
  row: DecisionJoin,
  links: readonly DecisionIssueLink[],
  related: ReadonlyMap<string, DecisionSummaryRow>,
  approvalExposed?: boolean,
) {
  return Effect.gen(function* () {
    const exposed =
      approvalExposed ??
      (yield* canReadDecisionApproval(access.reads, access.policy, row.decision.choices));
    const requiredApprover = yield* requiredApproverWith(
      access.reads,
      row.decision,
      row.project,
      exposed,
    );
    const contributor = yield* Effect.result(
      requireDecisionContributor(access.member, access.actionPolicy, row.project),
    );
    const contribution = Effect.fromResult(contributor);
    const canAnswer = yield* canAnswerDecisionWith(
      access.reads,
      access.member,
      access.actionPolicy,
      row.decision,
      row.project,
      contribution,
    );
    const assigned = row.decision.assigneeId
      ? yield* access.reads.member(row.decision.assigneeId)
      : undefined;
    const mayManage =
      exposed &&
      row.decision.status === "proposed" &&
      !row.project.archivedAt &&
      contributor._tag === "Success";
    const canChangeAnswer = yield* canChangeAnswerWith(
      access.member,
      row.decision,
      row.project,
      exposed,
      contribution,
    );
    const primary = row.decision.primaryIssueId;
    const issueOwner = links.find(
      ({ id, projectId }) => id === primary && projectId === row.project.id,
    )?.ownerId;
    const mapped = decisionDto(
      row,
      links,
      related,
      canAnswer,
      exposed,
      requiredApprover ? decisionMember(requiredApprover) : null,
      assigned ? decisionMember(assigned) : null,
      mayManage && mayReassignDecision(access.member, row.decision, row.project.leadId, issueOwner),
      mayManage && mayWithdrawDecision(access.member, row.decision),
      canChangeAnswer,
    );
    const approvalProgress = yield* approvalProgressWith(
      access.reads,
      row.decision,
      row.project,
      exposed,
    );
    if (approvalProgress && row.decision.status === "proposed") {
      for (const id of approvalProgress.approvers) {
        const member = yield* access.reads.member(id);
        if (member) mapped.requiredApprovers.push(decisionMember(member));
      }
    }
    return {
      ...(!mayReadAnswerNotes(access.member, row.decision) ? withoutAnswerComment(mapped) : mapped),
      approvalProgress,
    };
  });
}

// Snapshots saved before `madeBy` existed name a human maker only through `madeByUserId`,
// which was always the recording member, so their saved `recordedBy` is the maker.
export function withMadeBy(snapshot: unknown) {
  if (typeof snapshot !== "object" || snapshot === null || "madeBy" in snapshot) return snapshot;
  const legacy = snapshot as { madeByUserId?: unknown; recordedBy?: unknown };
  return {
    ...snapshot,
    madeBy: typeof legacy.madeByUserId === "string" ? legacy.recordedBy : null,
  };
}

export function groupDecisionLinks(
  rows: readonly ({ readonly decisionId: string } & DecisionIssueLink)[],
) {
  // MCP serialises the rows directly and includes the decision ID on each link.
  return Map.groupBy(rows, ({ decisionId }) => decisionId);
}

export function relatedDecisionIds(rows: readonly DecisionJoin[]) {
  return [
    ...new Set(
      rows
        .flatMap(({ decision }) => [decision.supersedesId, decision.supersededById])
        .filter((id) => id !== null),
    ),
  ];
}

export function searchPlan(term: string): SearchPlan {
  // Lowercase first so the Kelvin sign normalises to the ASCII K in a reference.
  const reference = term.toLowerCase().toUpperCase();
  if (decisionIdentifierPattern.test(reference))
    return { kind: "identifier", identifier: reference };
  if (/^D-[0-9]{0,10}$/u.test(reference)) {
    // Five or more digits name a short reference. The delimiter keeps it
    // distinct from a longer number and matches the same number in any project.
    return { kind: "prefix", prefix: reference.length >= 7 ? `${reference}-` : reference };
  }
  if (/^D-[0-9]{5,10}-(?:[A-Z])?$/u.test(reference)) return { kind: "prefix", prefix: reference };
  // The text predicate applies the database's case mapping to the original term.
  return { kind: "text", needle: term };
}

export function decisionFilterPlan(filters: DecisionFilters) {
  const { project, issue, madeByType, assigneeId, tag, q } = filters;
  if (issue !== undefined && !isUuid(issue) && !/^.+-[1-9][0-9]*$/u.test(issue))
    return Effect.fail(validationProblem("issue", "Use an issue ID or identifier such as BIO-42."));
  const search = q?.trim();
  const plan: DecisionFilterPlan = {
    projectIds: filters.projectIds?.map((id) => id.toLowerCase()),
    project:
      project === undefined
        ? undefined
        : isUuid(project)
          ? { id: project }
          : { key: project.toUpperCase() },
    issue:
      issue === undefined
        ? undefined
        : isUuid(issue)
          ? { id: issue }
          : { identifier: issue.toUpperCase() },
    madeByType,
    assigneeId,
    tag,
    search: search ? searchPlan(search) : undefined,
  };
  return Effect.succeed(plan);
}

export function decisionCounts(
  rows: readonly { readonly status: DecisionStatus; readonly count: number }[],
) {
  const counts = { proposed: 0, accepted: 0, rejected: 0, superseded: 0, withdrawn: 0, total: 0 };
  for (const { status, count } of rows) {
    counts[status] = count;
    counts.total += count;
  }
  return counts;
}

export type RevisionSummaryRow = Pick<
  RevisionRecord,
  "id" | "number" | "savedAt" | "changedFields" | "savedBy"
>;

export function revisionItem(row: RevisionSummaryRow): RevisionItem {
  return {
    id: row.id,
    number: row.number,
    savedAt: dateTime(row.savedAt),
    changedFields: row.changedFields,
    savedBy: row.savedBy,
  };
}

export function syntheticRevision(current: DecisionDto): RevisionRecord {
  return {
    id: current.id,
    number: current.revisionNumber,
    savedAt: new Date(current.updatedAt),
    savedBy: current.recordedBy,
    snapshot: current,
    changedFields: [],
  };
}

/** Saved revisions in ascending order, or the current decision as the only revision when none were saved. */
export function revisionHistory(
  current: DecisionDto,
  rows: readonly RevisionRecord[],
): readonly RevisionRecord[] {
  return rows.length ? rows : [syntheticRevision(current)];
}

const revisionScope = (scope: DecisionScope, decisionId: string) => ({
  org: scope.organisationId,
  decisionId,
});

const revisionKey = (number: number) => String(2147483647 - number).padStart(10, "0");

export function readRevisionCursor(scope: DecisionScope, decisionId: string, cursor?: string) {
  return Effect.flatMap(cursorAnchor(revisionScope(scope, decisionId), cursor), (anchor) => {
    if (anchor === undefined) return Effect.succeed(undefined);
    if (/^\d{10}$/u.test(anchor)) {
      const revision = 2147483647 - Number(anchor);
      if (revision >= -2147483648 && revision <= 2147483647) {
        return Effect.succeed(revision);
      }
    }
    return Effect.fail(problem(400, "The cursor is invalid for these filters."));
  });
}

function revisionPage(
  scope: DecisionScope,
  decisionId: string,
  rows: readonly RevisionSummaryRow[],
  limit = 50,
) {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return {
    items: items.map(revisionItem),
    nextCursor:
      last !== undefined && rows.length > limit
        ? cursorAfter(revisionScope(scope, decisionId), revisionKey(last.number))
        : null,
  };
}

export function paginateRevisionsWith<E, R>(
  scope: DecisionScope,
  current: DecisionDto,
  query: { readonly limit?: number; readonly cursor?: string },
  readPage: (
    afterNumber: number | undefined,
    limit: number,
  ) => Effect.Effect<readonly RevisionSummaryRow[], E, R>,
  hasSaved: () => Effect.Effect<boolean, E, R>,
) {
  return Effect.gen(function* () {
    const afterNumber = yield* readRevisionCursor(scope, current.id, query.cursor);
    const limit = query.limit ?? 50;
    const rows = yield* readPage(afterNumber, limit + 1);
    if (rows.length > 0) return revisionPage(scope, current.id, rows, limit);
    if (afterNumber === undefined || current.revisionNumber < afterNumber) {
      if (!(yield* hasSaved())) {
        return revisionPage(scope, current.id, [syntheticRevision(current)], limit);
      }
    }
    return revisionPage(scope, current.id, [], limit);
  });
}

/**
 * A saved snapshot as its caller may read it. Issues the caller cannot read drop out, and an
 * approval target stays hidden with its options and answer. A related decision shows only while
 * the current decision still names it.
 */
function redactRevision(
  saved: DecisionDto,
  current: DecisionDto,
  visibleIssueIds: ReadonlySet<string>,
  canReadApproval: boolean,
): DecisionDto {
  const items = saved.issues.items.filter(({ id }) => visibleIssueIds.has(id));
  const supersedes = saved.supersedesId === current.supersedesId ? saved.supersedes : null;
  const supersededBy = saved.supersededById === current.supersededById ? saved.supersededBy : null;
  return {
    ...saved,
    canChangeAnswer: false,
    canReassign: false,
    canWithdraw: false,
    withdrawalReason: canReadApproval ? (saved.withdrawalReason ?? null) : null,
    primaryIssueId:
      saved.primaryIssueId && visibleIssueIds.has(saved.primaryIssueId)
        ? saved.primaryIssueId
        : null,
    choices: canReadApproval ? saved.choices : null,
    requiredApprover: canReadApproval ? saved.requiredApprover : null,
    requiredApprovers: canReadApproval ? (saved.requiredApprovers ?? []) : [],
    approvalProgress: canReadApproval ? (saved.approvalProgress ?? null) : null,
    selectedOptionId: canReadApproval ? saved.selectedOptionId : null,
    customAnswer: canReadApproval ? (saved.customAnswer ?? null) : null,
    answerNotes: canReadApproval ? (saved.answerNotes ?? null) : null,
    answerProvenance: canReadApproval ? (saved.answerProvenance ?? null) : null,
    supersedes,
    supersededBy,
    supersedesId: supersedes?.id ?? null,
    supersededById: supersededBy?.id ?? null,
    issues: { items, count: items.length },
  };
}

export function revisionDetailWith<E>(
  access: DecisionAccess,
  current: DecisionDto,
  rows: readonly RevisionRecord[],
  revisionId: string,
  visibleIssueIds: (ids: readonly string[]) => Effect.Effect<ReadonlySet<string>, E>,
) {
  return Effect.gen(function* () {
    const index = rows.findIndex((row) => row.id === revisionId);
    const row = rows[index];
    if (!row)
      return yield* decisionMissingWith(
        access.authorisation,
        access.member,
        "Decision revision not found.",
      );
    const legacy = withMadeBy(row.snapshot) as DecisionDto;
    const saved = !mayReadAnswerNotes(access.member, { recordedById: current.recordedByUserId })
      ? withoutAnswerComment(legacy)
      : legacy;
    const snapshot: unknown = access.policy
      ? redactRevision(
          saved,
          current,
          yield* visibleIssueIds(saved.issues.items.map(({ id }) => id)),
          yield* canReadDecisionApproval(access.reads, access.policy, saved.choices ?? null),
        )
      : saved;
    return {
      revision: revisionItem(row),
      snapshot,
      currentVersion: current.version,
      currentRevisionNumber: current.revisionNumber,
      previousRevisionId: rows[index - 1]?.id ?? null,
      nextRevisionId: rows[index + 1]?.id ?? null,
    };
  });
}
