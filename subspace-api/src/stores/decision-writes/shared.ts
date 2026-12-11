import { Effect } from "effect";
import { isAdministrator, type Member } from "../../identity";
import { problem } from "../../problems";
import { decisionMissingWith } from "../decision-access/policy";
import { type DecisionDto, decisionMember, type DecisionRecord } from "../decision-reads/contract";
import { requireProjectContributor } from "../initiative-access/policy";
import type { DecisionWriteStore, EarlierApproval, ProjectRow } from "./contract";
import type { NewDecisionInput } from "./creation";

export function statusFields(status: DecisionRecord["status"], userId: string) {
  return {
    acceptedAt: status === "accepted" ? new Date() : null,
    acceptedByUserId: status === "accepted" ? userId : null,
    rejectedAt: status === "rejected" ? new Date() : null,
    rejectedByUserId: status === "rejected" ? userId : null,
  };
}

export function auditDecision(
  store: DecisionWriteStore,
  decision: DecisionDto,
  action: string,
  changes: Record<string, unknown>,
) {
  return store.audit({
    action,
    entityType: "Decision",
    entityId: decision.id,
    projectId: decision.projectId,
    summary: "Changed a project decision.",
    changes,
  });
}

export function saveRevision(
  store: DecisionWriteStore,
  member: Member,
  decisionId: string,
  changedFields: string[],
  existing = false,
) {
  return Effect.gen(function* () {
    const snapshot = yield* store.snapshot(decisionId);
    yield* store.insertRevision({
      id: snapshot.revisionNumber === 1 ? decisionId : undefined,
      decisionId,
      number: snapshot.revisionNumber,
      snapshot,
      savedBy: existing ? snapshot.recordedBy : decisionMember(member),
      savedAt: new Date(snapshot.updatedAt),
      changedFields,
    });
    return snapshot;
  });
}

export function replaceIssueLinks(
  store: DecisionWriteStore,
  record: DecisionRecord,
  issueIds: readonly string[],
  existingLinks: readonly string[] = [],
) {
  return Effect.gen(function* () {
    const ids = [...new Set(issueIds.map((issue) => issue.toLowerCase()))];
    for (const issueId of ids) {
      if (existingLinks.includes(issueId)) continue;
      const issue = yield* store.issue(issueId);
      if (!issue) return yield* Effect.fail(problem(404, "Issue not found."));
      if (issue.projectId !== record.projectId)
        return yield* Effect.fail(problem(400, "Decision issues must belong to its project."));
    }
    // The edit replaces the caller's visible links. Keep links outside that scope.
    const added = ids.filter((id) => !existingLinks.includes(id));
    const removed = existingLinks.filter((id) => !ids.includes(id));
    yield* store.editLinks(record.id, added, removed);
    return ids;
  });
}

export function predecessor(
  store: DecisionWriteStore,
  member: Member,
  projectId: string,
  targetId?: string | null,
  self?: string,
) {
  return Effect.gen(function* () {
    if (!targetId) return null;
    if (self && targetId === self)
      return yield* Effect.fail(problem(400, "A decision cannot supersede itself."));
    const found = yield* store.decision(targetId, projectId);
    if (!found)
      return yield* decisionMissingWith(
        store.authorisation,
        member,
        "The decision to supersede was not found in this project.",
      );
    if (found.decision.status !== "accepted" || found.decision.supersededById)
      return yield* Effect.fail(problem(409, "Choose a current accepted decision to supersede."));
    return found.decision;
  });
}

export function supersede(
  store: DecisionWriteStore,
  member: Member,
  target: DecisionRecord,
  replacementId: string | null,
) {
  return Effect.gen(function* () {
    yield* saveRevision(store, member, target.id, [], true);
    yield* store.updateDecision(target.id, {
      status: "superseded",
      supersededById: replacementId,
      version: target.version + 1,
    });
    const updated = yield* saveRevision(
      store,
      member,
      target.id,
      replacementId ? ["status", "supersededById"] : ["status"],
    );
    yield* auditDecision(store, updated, "decisionSuperseded", {
      supersededById: replacementId,
    });
  });
}

/**
 * Supersedes the proposed approvals that name these issues. With `older`, only the approvals of
 * an earlier revision of that document. The caller's transaction supplies the atomicity.
 */
export function supersedePendingApprovalsWith(
  store: DecisionWriteStore,
  member: Member,
  projectId: string,
  issueIds: readonly string[],
  older?: EarlierApproval,
  replacementId: string | null = null,
) {
  return Effect.gen(function* () {
    const earlier = yield* store.pendingApprovals(projectId, issueIds, older);
    for (const prior of earlier) yield* supersede(store, member, prior, replacementId);
  });
}

export function notifyDecision(
  store: DecisionWriteStore,
  decisionId: string,
  issueIds: readonly string[],
  kind: string,
) {
  return Effect.forEach(
    new Set(issueIds),
    (issueId) =>
      Effect.gen(function* () {
        yield* store.touchIssue(issueId);
        yield* store.recordActivity(issueId, kind, { decisionId });
      }),
    { discard: true },
  );
}

export function chatExpiry(member: Member, minutes: number | undefined, hasChoices: boolean) {
  return Effect.gen(function* () {
    if (!minutes) return undefined;
    if (member.agentRank !== "captain")
      return yield* Effect.fail(problem(403, "Only a captain can open a chat answer window."));
    if (!hasChoices)
      return yield* Effect.fail(problem(400, "A chat question needs selectable options."));
    return new Date(Date.now() + minutes * 60_000);
  });
}

export function validateAssignee(
  store: DecisionWriteStore,
  actor: Member,
  project: Pick<ProjectRow, "id" | "initiativeId">,
  assigneeId: string | null | undefined,
) {
  return Effect.gen(function* () {
    if (!assigneeId) return;
    const person = yield* store.approvals.member(assigneeId);
    if (!person?.active || person.agentRank)
      return yield* Effect.fail(
        problem(400, "Choose an active human who can answer in this project."),
      );
    if ((yield* store.authorisation.mode(actor)) === "scoped") {
      const candidate = person.tokenRole ? { ...person, role: person.tokenRole } : person;
      const scope = yield* store.authorisation.load(candidate, undefined, "scoped");
      if (project.initiativeId || !isAdministrator(candidate)) {
        const eligible = yield* Effect.result(requireProjectContributor(scope, project));
        if (eligible._tag === "Failure")
          return yield* Effect.fail(
            problem(400, "Choose an active human who can answer in this project."),
          );
      }
    }
  });
}

export function primaryIssueForProposal(
  store: DecisionWriteStore,
  projectId: string,
  ids: readonly string[],
  explicit: string | null | undefined,
  recordedByAgent: boolean,
) {
  return Effect.gen(function* () {
    const id = explicit?.toLowerCase() ?? (recordedByAgent && ids.length === 1 ? ids[0] : null);
    if (id && !ids.includes(id))
      return yield* Effect.fail(problem(400, "Choose a linked primary issue."));
    if (recordedByAgent && ids.length > 1 && !id)
      return yield* Effect.fail(problem(400, "Choose the primary work issue for this proposal."));
    if (!id) return null;
    const issue = yield* store.issue(id);
    if (!issue) return yield* Effect.fail(problem(404, "Issue not found."));
    if (issue.projectId !== projectId)
      return yield* Effect.fail(problem(400, "Decision issues must belong to its project."));
    return issue;
  });
}
