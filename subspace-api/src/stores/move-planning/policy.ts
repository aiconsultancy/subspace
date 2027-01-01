import { createHash } from "node:crypto";
import { Effect } from "effect";
import { estimatePoints } from "../../estimates";
import type { Member } from "../../identity";
import { problem } from "../../problems";
import { maximumMoveIssues, type MovePlanReads, type MoveProjectRow } from "./contract";

export type MoveQuery = { readonly destinationProjectId: string; readonly version: number };

export type MoveItem = {
  readonly id: string;
  readonly version: number;
  readonly oldIdentifier: string;
  readonly newIdentifier: string;
  readonly stateId: string;
  readonly stateName: string;
  readonly cycleCleared: boolean;
  readonly milestoneCleared: boolean;
  readonly estimateCleared: boolean;
  readonly parentDetached: boolean;
  readonly archived: boolean;
};

export type MovePlan = {
  readonly token: string;
  readonly issues: MoveItem[];
  readonly source: MoveProjectView;
  readonly destination: MoveProjectView;
  readonly firstNumber: number;
  readonly approvalPolicy: {
    readonly requireFrontendDesignApproval: boolean;
    readonly requiredHumanApprovalTypes: string[];
  };
  readonly approvalChecks: { readonly id: string; readonly projectId: string }[];
};

type MoveProjectView = { readonly id: string; readonly key: string; readonly name: string };

const view = (row: MoveProjectRow): MoveProjectView => ({
  id: row.id,
  key: row.key,
  name: row.name,
});

/**
 * Plans the move of an issue and its subtree into another project, from the reads of one backend.
 * The caller's transaction decides the isolation: a repeatable-read preview, or the write
 * transaction that also applies the plan. `lock` asks the reads to hold their rows until that
 * transaction ends. Identifiers are ordered bytewise, as the reference PostgreSQL database orders
 * them, and the token hashes the plan so a stale preview is refused.
 */
export function planMoveWith(
  reads: MovePlanReads,
  member: Member,
  reference: string,
  input: MoveQuery,
  lock: boolean,
) {
  return Effect.gen(function* () {
    const org = member.organisationId;
    const policy = yield* reads.scopedPolicy(member);
    const initial = yield* reads.issue(org, reference);
    if (!initial) return yield* Effect.fail(problem(404, "Issue not found."));
    const initialSource = yield* reads.project(org, initial.projectId, policy);
    if (!initialSource) return yield* Effect.fail(problem(404, "Issue not found."));
    const projectIds = [initial.projectId, input.destinationProjectId];
    if (lock) yield* reads.lockProjects(org, projectIds);
    // Previews retain one snapshot; writes must reread after locking the projects.
    const source = lock ? yield* reads.project(org, initial.projectId, policy) : initialSource;
    if (!source) return yield* Effect.fail(problem(404, "Project not found."));
    const destination = yield* reads.project(org, input.destinationProjectId, policy);
    if (!destination) return yield* Effect.fail(problem(404, "Project not found."));
    yield* reads.requireProjectWrite(member, source);
    yield* reads.requireProjectWrite(member, destination);
    if (source.id === destination.id || destination.archived || source.archived) {
      return yield* Effect.fail(problem(409, "Select a different active destination project."));
    }
    const rows = yield* reads.subtree(org, initial.id, lock);
    const root = rows.find((row) => row.id === initial.id);
    if (!root) return yield* Effect.fail(problem(404, "Issue not found."));
    if (root.version !== input.version)
      return yield* Effect.fail(problem(409, "The issue version is stale.", root.version));
    if (rows.length > maximumMoveIssues || rows.some(({ id }) => id === root.parentId))
      return yield* Effect.fail(problem(409, "At most 500 issues can move in one request."));
    const children = Map.groupBy(rows, ({ parentId }) => parentId);
    const subtree = [root];
    for (const current of subtree) subtree.push(...(children.get(current.id) ?? []));
    if (subtree.some((row) => row.projectId !== source.id)) {
      return yield* Effect.fail(
        problem(409, "Resolve cross-project descendants before moving this issue."),
      );
    }
    const catalogue = yield* reads.states(org, projectIds);
    const sourceStates = new Map(
      catalogue.filter(({ projectId }) => projectId === source.id).map((row) => [row.id, row]),
    );
    const choices = Map.groupBy(
      catalogue.filter(({ projectId }) => projectId === destination.id),
      ({ type }) => type,
    );
    if (destination.nextIssueNumber > 2_147_483_647 - subtree.length) {
      return yield* Effect.fail(problem(409, "The destination issue number limit was reached."));
    }
    const items: MoveItem[] = [];
    for (const [index, row] of subtree.entries()) {
      const from = sourceStates.get(row.stateId);
      const to = from ? choices.get(from.type)?.[0] : undefined;
      if (!to)
        return yield* Effect.fail(
          problem(409, "The destination has no equivalent workflow state."),
        );
      items.push({
        id: row.id,
        version: row.version,
        oldIdentifier: row.identifier,
        newIdentifier: `${destination.key}-${destination.nextIssueNumber + index}`,
        stateId: to.id,
        stateName: to.name,
        cycleCleared: row.cycleId !== null,
        milestoneCleared: row.milestoneId !== null,
        estimateCleared:
          row.estimate !== null &&
          !estimatePoints[destination.estimateScale].includes(row.estimate),
        parentDetached: index === 0 && row.parentId !== null,
        archived: row.archived,
      });
    }
    const token = createHash("sha256")
      .update(
        JSON.stringify([
          org,
          member.id,
          source.id,
          source.version,
          destination.id,
          destination.version,
          items,
        ]),
      )
      .digest("hex");
    return {
      token,
      issues: items,
      source: view(source),
      destination: view(destination),
      firstNumber: destination.nextIssueNumber,
      approvalPolicy: {
        requireFrontendDesignApproval: destination.requireFrontendDesignApproval,
        requiredHumanApprovalTypes: destination.requiredHumanApprovalTypes,
      },
      approvalChecks:
        destination.requireFrontendDesignApproval || destination.requiredHumanApprovalTypes.length
          ? subtree
              .filter(
                (row) =>
                  row.type !== "tracker" &&
                  (sourceStates.get(row.stateId)?.type === "started" || row.readyForAgents),
              )
              .map(({ id }) => ({ id, projectId: destination.id }))
          : [],
    } satisfies MovePlan;
  });
}
