import { Effect } from "effect";
import type { Member } from "../../identity";
import { problem } from "../../problems";
import type { ProjectReads } from "./contract";

export function readProjectWith(store: ProjectReads, member: Member, reference: string) {
  return Effect.gen(function* () {
    const policy = yield* store.scopedPolicy(member);
    const found = yield* store.projectLookup(member.organisationId, reference, policy);
    if (!found) return yield* Effect.fail(problem(404, "Project not found."));
    return { ...found, policy };
  });
}

export function readProjectForWriteWith(store: ProjectReads, member: Member, reference: string) {
  return Effect.gen(function* () {
    const found = yield* readProjectWith(store, member, reference);
    const actor = yield* store.requireProjectWrite(member, found.project);
    return { ...found, actor };
  });
}

/** Treat an issue in an unreadable project as missing. */
export function readIssueProjectWith(store: ProjectReads, member: Member, projectId: string) {
  return Effect.gen(function* () {
    const policy = yield* store.scopedPolicy(member);
    const found = yield* store.projectLookup(member.organisationId, projectId, policy);
    if (!found) return yield* Effect.fail(problem(404, "Issue not found."));
    return found;
  });
}

export function readIssueProjectForWriteWith(
  store: ProjectReads,
  member: Member,
  issue: { readonly projectId: string },
) {
  return Effect.gen(function* () {
    const found = yield* readIssueProjectWith(store, member, issue.projectId);
    const actor = yield* store.requireProjectWrite(member, found.project);
    return { ...found, actor };
  });
}
