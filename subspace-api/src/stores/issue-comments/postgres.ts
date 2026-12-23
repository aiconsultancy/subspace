import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { type Database } from "../../db";
import type { Member } from "../../identity";
import { localMedia } from "../../issue-media";
import { mentionPeople } from "../../mentions";
import { lockOrganisation } from "../../organisation-lock";
import { comments, decisions, issueActivity, users } from "../../schema";
import { scopeWorkReferences } from "../../work-references";
import { recordAuditPostgres } from "../audit/postgres";
import {
  lookupReadableIssuePostgres,
  postgresInitiativeAuthorisation,
} from "../initiative-access/postgres";
import { appendPostgresIssueActivity, touchIssuePostgres } from "../issue-activity/postgres";
import { projectAccessPostgres } from "../project-access/postgres";
import { lookupProjectPostgres } from "../project-lookup/postgres";
import type { IssueCommentStore } from "./contract";
import { commentQueries } from "./query";

type Db = (typeof Database)["Service"];

/**
 * The PostgreSQL comment statements, on the caller's connection. Writes use the caller's
 * transaction and acquire the organisation lock before reading the issue.
 */
export function postgresIssueCommentStore(db: Db, member: Member): IssueCommentStore {
  const org = member.organisationId;
  const query = commentQueries(
    { comments, users, issueActivity, decisions },
    org,
    sql`date_trunc('milliseconds', ${issueActivity.createdAt})`,
    sql`date_trunc('milliseconds', ${comments.createdAt})`,
  );
  const { scoped } = postgresInitiativeAuthorisation(db);
  const commentSelection = () =>
    db
      .select({ comment: comments, author: users })
      .from(comments)
      .innerJoin(users, query.authorJoin);
  return {
    ...projectAccessPostgres(db),
    lockForWrite: () => lockOrganisation(db, org, "update").pipe(Effect.asVoid),
    issueByReference: (reference) =>
      Effect.flatMap(scoped(member), (policy) =>
        lookupReadableIssuePostgres(db, member, policy, reference),
      ),
    projectLookup: (organisationId, reference, policy) =>
      lookupProjectPostgres(db, organisationId, reference, policy),
    commentRows: (issueId, commentId) => commentSelection().where(query.rows(issueId, commentId)),
    commentRowsByIds: (issueId, commentIds) =>
      commentIds.length
        ? commentSelection().where(query.rowsByIds(issueId, commentIds))
        : Effect.succeed([]),
    discussionRows: (issueId, filters, after, limit) =>
      db
        .select({ comment: comments, author: users, replyCount: query.replyCount })
        .from(comments)
        .innerJoin(users, query.authorJoin)
        .where(query.discussion(issueId, filters, after))
        .orderBy(...query.discussionOrder)
        .limit(limit),
    threadRows: (issueId, rootId) => commentSelection().where(query.thread(issueId, rootId)),
    rootComment: (issueId, commentId) =>
      db
        .select()
        .from(comments)
        .where(query.root(issueId, commentId))
        .pipe(Effect.map(([row]) => row)),
    replyCount: (issueId, rootId) =>
      db
        .select({ count: sql<number>`count(*)::int` })
        .from(comments)
        .where(query.replies(issueId, rootId))
        .pipe(Effect.map((rows) => rows[0]?.count ?? 0)),
    mentionPeople: (ids) => mentionPeople(db, member, [...ids]),
    media: (issueId, body, strict) => localMedia(db, member, issueId, body, strict),
    timeline: (issueId, page) => {
      const base = db
        .select({ event: issueActivity, actor: users })
        .from(issueActivity)
        .leftJoin(users, query.actorJoin)
        .where(query.timeline(issueId, page?.after))
        .orderBy(...query.timelineOrder);
      return page?.limit === undefined ? base : base.limit(page.limit);
    },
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
        .where(query.decisionRefs(ids)),
    activeStatus: (issueId, authorId) =>
      db
        .select()
        .from(comments)
        .where(query.activeStatus(issueId, authorId))
        .pipe(Effect.map(([row]) => row)),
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
        .where(query.row(issueId, commentId))
        .returning()
        .pipe(Effect.map(([row]) => row)),
    touchIssue: (issueId) => touchIssuePostgres(db, org, issueId),
    recordActivity: (activity) => appendPostgresIssueActivity(db, activity).pipe(Effect.asVoid),
    recordAudit: (actor, fields) => recordAuditPostgres(db, actor, fields).pipe(Effect.asVoid),
  };
}
