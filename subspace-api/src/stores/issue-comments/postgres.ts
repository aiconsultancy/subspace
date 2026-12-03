import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { Effect } from "effect";
import { type Database } from "../../db";
import type { Member } from "../../identity";
import { localMedia } from "../../issue-media";
import { mentionPeople } from "../../mentions";
import { comments, decisions, issueActivity, issues, users } from "../../schema";
import { scopeWorkReferences } from "../../work-references";
import {
  lookupReadableIssuePostgres,
  postgresInitiativeAuthorisation,
} from "../initiative-access/postgres";
import { appendPostgresIssueActivity } from "../issue-activity/postgres";
import { projectAccessPostgres } from "../project-access/postgres";
import { lookupProjectPostgres } from "../project-lookup/postgres";
import type { IssueCommentStore } from "./contract";

type Db = (typeof Database)["Service"];

/**
 * The PostgreSQL comment statements. The caller's transaction supplies the snapshot its reads see
 * and any lock it takes.
 */
export function postgresIssueCommentStore(db: Db, member: Member): IssueCommentStore {
  const org = member.organisationId;
  const { scoped } = postgresInitiativeAuthorisation(db);
  return {
    ...projectAccessPostgres(db),
    issueByReference: (reference) =>
      Effect.flatMap(scoped(member), (policy) =>
        lookupReadableIssuePostgres(db, member, policy, reference),
      ),
    projectLookup: (organisationId, reference, policy) =>
      lookupProjectPostgres(db, organisationId, reference, policy),
    commentRows: (issueId, commentId) =>
      db
        .select({ comment: comments, author: users })
        .from(comments)
        .innerJoin(users, and(eq(users.organisationId, org), eq(users.id, comments.authorId)))
        .where(
          and(
            eq(comments.organisationId, org),
            issueId ? eq(comments.issueId, issueId) : undefined,
            commentId ? eq(comments.id, commentId) : undefined,
          ),
        ),
    rootComment: (issueId, commentId) =>
      db
        .select()
        .from(comments)
        .where(
          and(
            eq(comments.organisationId, org),
            eq(comments.issueId, issueId),
            eq(comments.id, commentId),
            isNull(comments.parentCommentId),
            isNull(comments.deletedAt),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    replyCount: (issueId, rootId) =>
      db
        .select({ count: sql<number>`count(*)::int` })
        .from(comments)
        .where(
          and(
            eq(comments.organisationId, org),
            eq(comments.issueId, issueId),
            eq(comments.parentCommentId, rootId),
          ),
        )
        .pipe(Effect.map((rows) => rows[0]?.count ?? 0)),
    mentionPeople: (ids) => mentionPeople(db, member, [...ids]),
    media: (issueId, body, strict) => localMedia(db, member, issueId, body, strict),
    timeline: (issueId) =>
      db
        .select({ event: issueActivity, actor: users })
        .from(issueActivity)
        .leftJoin(users, and(eq(users.organisationId, org), eq(users.id, issueActivity.actorId)))
        .where(and(eq(issueActivity.organisationId, org), eq(issueActivity.issueId, issueId))),
    visibleTimelineData: (projectId, entries) =>
      Effect.flatMap(scoped(member), (policy) =>
        scopeWorkReferences(
          db,
          member,
          policy,
          entries.map(({ event }) => ({
            projectId,
            data: event.data,
          })),
        ),
      ),
    decisionRefs: (ids) =>
      db
        .select({ id: decisions.id, title: decisions.title, status: decisions.status })
        .from(decisions)
        .where(and(eq(decisions.organisationId, org), inArray(decisions.id, [...ids]))),
    insertComment: (values) =>
      db
        .insert(comments)
        .values(values)
        .returning()
        .pipe(Effect.map(([row]) => row)),
    updateComment: (issueId, commentId, change) =>
      db
        .update(comments)
        .set(change)
        .where(
          and(
            eq(comments.organisationId, org),
            eq(comments.issueId, issueId),
            eq(comments.id, commentId),
          ),
        )
        .returning()
        .pipe(Effect.map(([row]) => row)),
    touchIssue: (issueId) =>
      db
        .update(issues)
        .set({ lastActivityAt: sql`greatest(${issues.lastActivityAt}, now())` })
        .where(and(eq(issues.organisationId, org), eq(issues.id, issueId)))
        .pipe(Effect.asVoid),
    recordActivity: (activity) => appendPostgresIssueActivity(db, activity).pipe(Effect.asVoid),
  };
}
