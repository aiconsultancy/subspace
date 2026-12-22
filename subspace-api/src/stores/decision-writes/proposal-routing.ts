import { Effect } from "effect";
import { isAdministrator, type Member } from "../../identity";
import { problem } from "../../problems";
import type { DecisionRecord } from "../decision-reads/contract";
import { requireProjectContributor } from "../initiative-access/policy";
import type { DecisionWriteStore, ProjectRow } from "./contract";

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

export function validateAssignee(
  store: Pick<DecisionWriteStore, "approvals" | "authorisation">,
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
      // A token role can outlive the deployment setting that made it authoritative.
      const tokenRoles = actor.roleSource === "token" || actor.roleSource === "lowerOfBoth";
      const candidate =
        tokenRoles && person.tokenRole ? { ...person, role: person.tokenRole } : person;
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
