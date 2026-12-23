import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import type { Member } from "../../identity";
import { scopedInitiativePolicy } from "../../initiative-policy";
import { mediaRemoval } from "../../issue-media";
import { projects, uploads, users } from "../../schema";
import { lookupIssuePostgres } from "../issue-lookup/postgres";
import { projectIdScope } from "../project-lookup/query";
import { lookupProjectPostgres } from "../project-lookup/postgres";
import type { MediaReadStore, MediaRow } from "./contract";
import {
  issueMediaFilter,
  mediaProjectVisibilityFilter,
  projectMediaFilter,
  readyMediaFilter,
  uploaderJoin,
} from "./query";

/** An issue is readable when no initiative scope applies, or its project is visible to the member. */
export function readableIssuePostgres(db: EffectPgDatabase, member: Member, reference: string) {
  return Effect.gen(function* () {
    const issue = yield* lookupIssuePostgres(db, member.organisationId, reference);
    if (!issue) return undefined;
    const policy = yield* scopedInitiativePolicy(db, member);
    if (!policy) return issue;
    const [visible] = yield* db
      .select({ id: projects.id })
      .from(projects)
      .where(
        mediaProjectVisibilityFilter(projects, member.organisationId, issue.projectId, policy),
      );
    return visible ? issue : undefined;
  });
}

/** The project under the member's initiative scope, as the project reads resolve it. */
export function readableProjectPostgres(db: EffectPgDatabase, member: Member, reference: string) {
  return Effect.gen(function* () {
    const policy = yield* scopedInitiativePolicy(db, member);
    const found = yield* lookupProjectPostgres(db, member.organisationId, reference, policy);
    return found?.project;
  });
}

export function mediaReadStorePostgres(db: EffectPgDatabase): MediaReadStore {
  return {
    projectMedia: (member, reference, filter, read) =>
      Effect.gen(function* () {
        const project = yield* readableProjectPostgres(db, member, reference);
        const rows: readonly MediaRow[] = project
          ? yield* db
              .select({ upload: uploads, uploader: users })
              .from(uploads)
              .innerJoin(users, uploaderJoin(uploads, users))
              .where(projectMediaFilter(uploads, member.organisationId, project.id, filter))
          : [];
        return yield* read({ project, rows });
      }),
    projectFile: (member, id) =>
      Effect.gen(function* () {
        const [found] = yield* db
          .select({ upload: uploads, uploader: users })
          .from(uploads)
          .innerJoin(users, uploaderJoin(uploads, users))
          .where(readyMediaFilter(uploads, member.organisationId, id, "project"));
        if (!found?.upload.projectId) return undefined;
        const project = yield* readableProjectPostgres(db, member, found.upload.projectId);
        return project ? { ...found, project } : undefined;
      }),
    issueMedia: (member, reference, filter, read) =>
      Effect.gen(function* () {
        const issue = yield* readableIssuePostgres(db, member, reference);
        const rows = issue
          ? yield* db
              .select({ upload: uploads, uploader: users, projectArchivedAt: projects.archivedAt })
              .from(uploads)
              .innerJoin(users, uploaderJoin(uploads, users))
              .innerJoin(projects, projectIdScope(projects, member.organisationId, issue.projectId))
              .where(issueMediaFilter(uploads, member.organisationId, issue.id, filter))
          : [];
        return yield* read({
          issue,
          rows,
          removal: (target, ids) =>
            rows[0]?.projectArchivedAt
              ? Effect.succeed(() => "archived" as const)
              : mediaRemoval(db, target, ids),
        });
      }),
    readyMedia: (organisationId, id, kind) =>
      db
        .select()
        .from(uploads)
        .where(readyMediaFilter(uploads, organisationId, id, kind))
        .pipe(Effect.map(([row]) => row)),
    readableIssue: (member, reference) => readableIssuePostgres(db, member, reference),
    scopedAccess: (member) =>
      scopedInitiativePolicy(db, member).pipe(Effect.map((policy) => policy !== null)),
  };
}
