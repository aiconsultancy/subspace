import { Effect } from "effect";
import { problem } from "../../problems";
import type { IssueChange, IssueEditRow, IssueEditStore } from "./contract";

export function requireIssue(store: Pick<IssueEditStore, "issue">, reference: string) {
  return Effect.gen(function* () {
    const issue = yield* store.issue(reference);
    if (!issue) return yield* Effect.fail(problem(404, "Issue not found."));
    return issue;
  });
}

export const requireIssueActive = (
  issue: Pick<IssueEditRow, "archivedAt">,
  project: { readonly archivedAt: Date | null },
) =>
  issue.archivedAt || project.archivedAt
    ? Effect.fail(problem(409, "Unarchive the issue and project before editing."))
    : Effect.void;

const staleIssue = (version: number) => problem(409, "The issue version is stale.", version);

export const requireIssueVersion = (issue: Pick<IssueEditRow, "version">, version: number) =>
  issue.version === version ? Effect.void : Effect.fail(staleIssue(issue.version));

/** Makes one versioned edit, including the issue's update and activity times. */
export function updateVersionedIssue(
  store: Pick<IssueEditStore, "issue" | "updateIssue">,
  issue: Pick<IssueEditRow, "id" | "version">,
  change: Omit<IssueChange, "version">,
) {
  return Effect.gen(function* () {
    const updated = yield* store.updateIssue(
      issue.id,
      { ...change, version: issue.version + 1 },
      issue.version,
    );
    if (updated) return updated;
    const current = yield* requireIssue(store, issue.id);
    return yield* Effect.fail(staleIssue(current.version));
  });
}
