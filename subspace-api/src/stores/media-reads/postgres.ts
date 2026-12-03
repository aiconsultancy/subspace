import { and, eq, or } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import type { Member } from "../../identity";
import { scopedInitiativePolicy, visibleProjectFilter } from "../../initiative-policy";
import { mediaRemoval } from "../../issue-media";
import { projects, uploads, users } from "../../schema";
import { lookupIssuePostgres } from "../issue-lookup/postgres";
import type { MediaReadStore, MediaRow } from "./contract";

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
        and(
          eq(projects.organisationId, member.organisationId),
          eq(projects.id, issue.projectId),
          visibleProjectFilter(policy, projects.initiativeId),
        ),
      );
    return visible ? issue : undefined;
  });
}

export function mediaReadStorePostgres(db: EffectPgDatabase): MediaReadStore {
  return {
    issueMedia: (member, reference, filter, read) =>
      Effect.gen(function* () {
        const issue = yield* readableIssuePostgres(db, member, reference);
        const rows: readonly MediaRow[] = issue
          ? yield* db
              .select({ upload: uploads, uploader: users })
              .from(uploads)
              .innerJoin(
                users,
                and(
                  eq(users.organisationId, member.organisationId),
                  eq(users.id, uploads.uploadedById),
                ),
              )
              .where(
                and(
                  eq(uploads.organisationId, member.organisationId),
                  eq(uploads.issueId, issue.id),
                  filter.kind === "all" ? undefined : eq(uploads.kind, filter.kind),
                  eq(uploads.state, filter.state),
                ),
              )
          : [];
        return yield* read({
          issue,
          rows,
          removal: (target, ids) => mediaRemoval(db, target, ids),
        });
      }),
    readyMedia: (organisationId, id, kind) =>
      db
        .select()
        .from(uploads)
        .where(
          and(
            eq(uploads.organisationId, organisationId),
            eq(uploads.id, id),
            kind ? eq(uploads.kind, kind) : or(eq(uploads.kind, "image"), eq(uploads.kind, "file")),
            eq(uploads.state, "ready"),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    readableIssue: (member, reference) => readableIssuePostgres(db, member, reference),
    scopedAccess: (member) =>
      scopedInitiativePolicy(db, member).pipe(Effect.map((policy) => policy !== null)),
  };
}
