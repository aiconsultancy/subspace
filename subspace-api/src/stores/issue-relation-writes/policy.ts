import { Effect } from "effect";
import type { Member } from "../../identity";
import { problem } from "../../problems";
import { readIssueProjectForWriteWith, readProjectWith } from "../project-access/policy";
import type {
  IssueRelationWriteStore,
  RelationEdge,
  RelationIssue,
  RelationReferences,
} from "./contract";

const referenceKinds = ["blocks", "blockedBy", "relatedTo"] as const;
type ReferenceKind = (typeof referenceKinds)[number];

/**
 * The edge one reference stores. `blocks` runs from the issue, `blockedBy` runs to it, and
 * `relatedTo` runs from the lower issue ID, so either side of the pair stores the same row.
 */
function relationEdge(kind: ReferenceKind, issueId: string, otherId: string): RelationEdge {
  const reverse = kind === "blockedBy" || (kind === "relatedTo" && otherId < issueId);
  return {
    kind: kind === "blockedBy" ? "blocks" : kind,
    sourceId: reverse ? otherId : issueId,
    targetId: reverse ? issueId : otherId,
  };
}

function requireIssue(store: IssueRelationWriteStore, reference: string) {
  return Effect.gen(function* () {
    const issue = yield* store.issue(reference);
    if (!issue) return yield* Effect.fail(problem(404, "Issue not found."));
    return issue;
  });
}

/**
 * Removals run before additions. No reference may name the issue itself, and an addition may not
 * name an archived issue, so a link to an archived issue can still be removed. Each referenced
 * issue must sit in a project the member may write.
 */
function writeEdges(
  store: IssueRelationWriteStore,
  member: Member,
  issue: RelationIssue,
  references: RelationReferences | null | undefined,
  creating: boolean,
  changed: Set<string>,
) {
  return Effect.gen(function* () {
    const touched: string[] = [];
    for (const kind of referenceKinds)
      for (const reference of new Set(references?.[kind])) {
        const other = yield* requireIssue(store, reference);
        yield* readIssueProjectForWriteWith(store, member, other);
        if (other.id === issue.id || (creating && other.archivedAt))
          return yield* Effect.fail(problem(400, "Relate this issue to a different active issue."));
        const edge = relationEdge(kind, issue.id, other.id);
        if (yield* creating ? store.addEdge(edge) : store.deleteEdge(edge)) changed.add(other.id);
        touched.push(other.id);
      }
    return touched;
  });
}

function requireAcyclicDuplicate(
  store: IssueRelationWriteStore,
  issueId: string,
  targetId: string,
) {
  return Effect.gen(function* () {
    const targets = new Map(
      (yield* store.duplicateEdges()).map((edge) => [edge.sourceId, edge.targetId]),
    );
    let next: string | undefined = targetId;
    while (next) {
      if (next === issueId)
        return yield* Effect.fail(problem(409, "The duplicate link would create a cycle."));
      next = targets.get(next);
    }
  });
}

/**
 * Replaces an issue's relations inside the caller's write transaction. `duplicateOf` is `undefined`
 * when the change leaves duplicates alone, `null` to remove the duplicate link, or a reference to
 * set it. Returns what the issue's activity says of it, and the other issues whose relations changed.
 */
export function replaceIssueRelationsWith(
  store: IssueRelationWriteStore,
  member: Member,
  issue: RelationIssue,
  add?: RelationReferences | null,
  remove?: RelationReferences | null,
  duplicateOf?: string | null,
) {
  return Effect.gen(function* () {
    const changed = new Set<string>();
    const removed = yield* writeEdges(store, member, issue, remove, false, changed);
    const added = yield* writeEdges(store, member, issue, add, true, changed);
    const linked = new Set(added);
    // Activity describes the targets named by this write, not the current relation graph.
    const result = () => ({
      activity: {
        ...(linked.size && { relatedIssueIds: [...linked] }),
        ...(removed.length && { removedIssueIds: [...new Set(removed)] }),
      },
      changed,
    });
    if (duplicateOf === undefined) return result();
    const duplicated = yield* store.deleteDuplicateEdges(issue.id);
    for (const id of duplicated) changed.add(id);
    const { project } = yield* readProjectWith(store, member, issue.projectId);
    if (duplicateOf === null) {
      const state = yield* store.stateOf(project.id, issue.stateId);
      if (state?.type === "duplicate") yield* store.setState(issue.id, project.defaultStateId);
      return result();
    }
    const target = yield* requireIssue(store, duplicateOf);
    yield* readIssueProjectForWriteWith(store, member, target);
    if (target.id === issue.id || target.archivedAt || issue.type === "tracker")
      return yield* Effect.fail(
        problem(400, "Select a different active issue as the duplicate target."),
      );
    yield* requireAcyclicDuplicate(store, issue.id, target.id);
    const duplicateState = yield* store.duplicateState(project.id);
    if (!duplicateState)
      return yield* Effect.fail(problem(409, "The project needs a duplicate state."));
    yield* store.addDuplicateEdge(issue.id, target.id);
    yield* store.setState(issue.id, duplicateState.id);
    linked.add(target.id);
    changed.add(target.id);
    return result();
  });
}
