import { Effect } from "effect";
import { type Member } from "../../identity";
import { problem } from "../../problems";
import { issueActivityInput } from "../issue-activity/activity";
import { readIssueProjectForWriteWith, readIssueProjectWith } from "../project-access/policy";
import type { IssueScopeReads, IssueScopeWrites } from "./contract";

/** An issue the member can read, with its project. */
export function readableIssue(store: IssueScopeReads, member: Member, reference: string) {
  return Effect.gen(function* () {
    const issue = yield* store.issueByReference(member.organisationId, reference);
    if (!issue) return yield* Effect.fail(problem(404, "Issue not found."));
    const { project } = yield* readIssueProjectWith(store, member, issue.projectId);
    return { issue, project };
  });
}

/**
 * An unarchived issue the member may write to, under the organisation's write lock, so the issue,
 * its project and the records on it hold still. `records` names them in the archive refusal.
 */
export function writableIssue(
  store: IssueScopeWrites,
  member: Member,
  reference: string,
  records: string,
) {
  return Effect.gen(function* () {
    yield* store.lockIssues(member.organisationId);
    const found = yield* readableIssue(store, member, reference);
    const issue = yield* store.lockIssue(member.organisationId, found.issue);
    if (!issue) return yield* Effect.fail(problem(404, "Issue not found."));
    const { project } = yield* readIssueProjectForWriteWith(store, member, issue);
    if (issue.archivedAt || project.archivedAt)
      return yield* Effect.fail(
        problem(409, `Unarchive the issue and project before changing ${records}.`),
      );
    return issue;
  });
}

/** Marks the issue as changed and records the change in its activity. */
export function recordIssueActivity(
  store: Pick<IssueScopeWrites, "touchIssue" | "recordActivity">,
  member: Member,
  issueId: string,
  kind: string,
  data: Record<string, unknown>,
) {
  return Effect.gen(function* () {
    yield* store.touchIssue(member.organisationId, issueId);
    yield* store.recordActivity(issueActivityInput(member, issueId, kind, data));
  });
}
