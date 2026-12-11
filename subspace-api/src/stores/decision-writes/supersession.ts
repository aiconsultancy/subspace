import { Effect } from "effect";
import type { Member } from "../../identity";
import { problem } from "../../problems";
import { decisionMissingWith } from "../decision-access/policy";
import type { DecisionRecord } from "../decision-reads/contract";
import type { DecisionWriteStore, EarlierApproval } from "./contract";
import { auditDecision, saveRevision } from "./revisions";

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

export function restoreSuperseded(
  store: DecisionWriteStore,
  member: Member,
  replacement: Pick<DecisionRecord, "id" | "projectId" | "supersedesId">,
) {
  return Effect.gen(function* () {
    if (!replacement.supersedesId) return;
    const predecessor = (yield* store.decision(replacement.supersedesId, replacement.projectId))
      ?.decision;
    if (predecessor?.status !== "superseded" || predecessor.supersededById !== replacement.id)
      return;
    yield* saveRevision(store, member, predecessor.id, [], true);
    yield* store.updateDecision(predecessor.id, {
      status: "accepted",
      supersededById: null,
      version: predecessor.version + 1,
    });
    const restored = yield* saveRevision(store, member, predecessor.id, [
      "status",
      "supersededById",
    ]);
    yield* auditDecision(store, restored, "decisionStatusChanged", {
      before: "superseded",
      after: "accepted",
    });
  });
}
