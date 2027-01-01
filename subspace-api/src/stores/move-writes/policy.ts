import { Effect } from "effect";
import type { Member } from "../../identity";
import { problem } from "../../problems";
import { requireMoveOwnershipWith } from "../fleet-ownership/policy";
import { requireHumanApprovalsWith } from "../human-approvals/policy";
import { type MoveItem, type MoveQuery, planMoveWith } from "../move-planning/policy";
import { refreshTrackerStates, untoldIssues } from "../tracker-refresh/policy";
import type { MoveChange, MoveWriteStore } from "./contract";

export type MoveRequest = MoveQuery & { readonly token: string };

/**
 * Moves an issue subtree on the caller's write transaction, after the write lock is held. The plan
 * is revalidated under that lock, so a stale preview is refused before any row changes. Returns
 * the moved issues, with the versions they now have, for the caller's reply.
 */
export function moveIssueWith(
  store: MoveWriteStore,
  member: Member,
  reference: string,
  input: MoveRequest,
) {
  return Effect.gen(function* () {
    yield* store.lockOrganisation();
    const before = yield* store.issue(reference);
    if (!before) return yield* Effect.fail(problem(404, "Issue not found."));
    const plan = yield* planMoveWith(store.plan, member, reference, input, true);
    yield* requireMoveOwnershipWith(store.fleet, member, plan.source.id, plan.destination.id);
    if (input.token !== plan.token)
      return yield* Effect.fail(problem(409, "The move changed. Request a fresh preview."));
    for (const issue of plan.approvalChecks)
      yield* requireHumanApprovalsWith(store.approvals, issue, plan.approvalPolicy);
    yield* store.supersedePending(
      plan.source.id,
      plan.issues.map((row) => row.id),
    );
    yield* store.addAliases(
      plan.issues.map((row) => ({ identifier: row.oldIdentifier, issueId: row.id })),
    );
    const moved: MoveItem[] = [];
    for (const [index, row] of plan.issues.entries()) {
      const projectRank = yield* store.allocateRank({ projectId: plan.destination.id });
      const change = changeFor(plan.destination.id, plan.firstNumber + index, row, projectRank);
      yield* store.moveIssue(row.id, change);
      yield* store.recordMoved(row.id, {
        oldIdentifier: row.oldIdentifier,
        newIdentifier: row.newIdentifier,
        sourceProjectId: plan.source.id,
      });
      moved.push({ ...row, version: change.version });
    }
    yield* store.setNextIssueNumber(plan.destination.id, plan.firstNumber + plan.issues.length);
    if (before.parentId) {
      const ancestry = yield* refreshTrackerStates(store.trackers, [before.parentId]);
      // Who reads the source project alone gets no event of an issue that left it.
      yield* store.hintIssues(untoldIssues(ancestry, plan.destination.id, [before.parentId]));
    }
    return { id: plan.issues[0]!.id, moved };
  });
}

function changeFor(
  projectId: string,
  number: number,
  row: MoveItem,
  projectRank: number,
): MoveChange {
  return {
    projectId,
    projectRank,
    identifier: row.newIdentifier,
    number,
    stateId: row.stateId,
    cycleId: null,
    cycleJoinedAt: null,
    milestoneId: null,
    estimate: row.estimateCleared ? null : undefined,
    ...(row.parentDetached ? { parentId: null, subIssueRank: null } : {}),
    version: row.version + 1,
  };
}
