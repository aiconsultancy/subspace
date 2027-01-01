import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { recordAuditSqlite } from "../audit/sqlite";
import { sqliteReferenceIds } from "../../db/reference-ids";
import { sqliteReadSnapshot, type SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import type { ActivityQuery, CommentInput, StatusComment } from "../../issue-contract";
import { scopeWorkReferencesWith } from "../../work-references";
import {
  lookupReadableIssueSqlite,
  sqliteInitiativeAuthorisation,
} from "../initiative-access/sqlite";
import { localMediaByBodySqlite } from "../issue-media/sqlite";
import { mentionPeopleSqlite } from "../mention-people/sqlite";
import {
  type SqliteIssueTransaction,
  type AppendSqliteIssueActivity,
  type SqliteIssueActivity,
  touchIssueSqlite,
} from "../issue-activity/sqlite";
import { projectAccessSqlite } from "../project-access/sqlite";
import { lookupProjectSqlite } from "../project-lookup/sqlite";
import { sqliteWorkReferenceStore } from "../work-references/sqlite";
import type { IssueCommentReadStore, IssueCommentStore } from "./contract";
import { decisionApprovalReadsSqlite } from "../decision-access/sqlite";
import { commentQueries } from "./query";
import { decisionReferenceQuery, timelineReferences } from "./references";
import {
  changeCommentWith,
  type CommentChange,
  type CommentQuery,
  createCommentWith,
  getCommentWith,
  issueTimelineWith,
  listCommentsWith,
  locateCommentWith,
  setStatusCommentWith,
} from "./policy";

/** The SQLite comment reads, inside the caller's transaction. */
export function sqliteIssueCommentReadStore(
  tx: SqliteIssueTransaction,
  member: Member,
): IssueCommentReadStore {
  const org = member.organisationId;
  const query = commentQueries(sqlite, org);
  const authorisation = sqliteInitiativeAuthorisation(tx);
  const decision = decisionReferenceQuery(sqlite.decisions, org, sqliteReferenceIds);
  const commentSelection = () =>
    tx
      .select({ comment: sqlite.comments, author: sqlite.users })
      .from(sqlite.comments)
      .innerJoin(sqlite.users, query.authorJoin);
  return {
    issueByReference: (reference) =>
      Effect.flatMap(authorisation.scoped(member), (policy) =>
        lookupReadableIssueSqlite(tx, member, policy, reference),
      ),
    commentRows: (issueId, commentId) => commentSelection().where(query.rows(issueId, commentId)),
    commentRowsByIds: (issueId, commentIds) =>
      commentIds.length
        ? commentSelection().where(query.rowsByIds(issueId, commentIds))
        : Effect.succeed([]),
    discussionRows: (issueId, filters, after, limit) =>
      tx
        .select({ comment: sqlite.comments, author: sqlite.users, replyCount: query.replyCount })
        .from(sqlite.comments)
        .innerJoin(sqlite.users, query.authorJoin)
        .where(query.discussion(issueId, filters, after))
        .orderBy(...query.oldestFirst)
        .limit(limit),
    firstReplies: (issueId, rootIds, limit) =>
      commentSelection()
        .where(query.firstReplies(issueId, rootIds, limit))
        .orderBy(...query.oldestFirst),
    threadRows: (issueId, rootId) => commentSelection().where(query.thread(issueId, rootId)),
    rootComment: (issueId, commentId) =>
      tx
        .select()
        .from(sqlite.comments)
        .where(query.root(issueId, commentId))
        .pipe(Effect.map(([row]) => row)),
    replyCount: (issueId, rootId) =>
      tx
        .select({ count: sql<number>`count(*)` })
        .from(sqlite.comments)
        .where(query.replies(issueId, rootId))
        .pipe(Effect.map(([row]) => row?.count ?? 0)),
    mentionPeople: (ids) => mentionPeopleSqlite(tx, org, [...ids]),
    media: (issueId, bodies, strict) => localMediaByBodySqlite(tx, member, issueId, bodies, strict),
    timeline: (issueId, page) => {
      const { where, orderBy } = query.timeline(issueId, page?.after, page?.kind);
      const base = tx
        .select({ event: sqlite.issueActivity, actor: sqlite.users })
        .from(sqlite.issueActivity)
        .leftJoin(sqlite.users, query.actorJoin)
        .where(where)
        .orderBy(...orderBy);
      return page?.limit === undefined ? base : base.limit(page.limit);
    },
    timelineContext: (projectId, entries) =>
      Effect.gen(function* () {
        const policy = yield* authorisation.scoped(member);
        const data = yield* scopeWorkReferencesWith(
          sqliteWorkReferenceStore(tx),
          member,
          policy,
          entries.map(({ event }) => ({ projectId, data: event.data })),
        );
        const references = yield* timelineReferences(
          sqlite,
          (query) => tx.all(query),
          {
            member,
            includeIds: sqliteReferenceIds,
            policy,
            authorisation,
            approvals: decisionApprovalReadsSqlite(tx, member),
            readPeople: (ids) => mentionPeopleSqlite(tx, org, ids),
            readDecisions: (ids, projects) =>
              tx
                .select(decision.selection)
                .from(sqlite.decisions)
                .where(decision.scope(ids, projects)),
          },
          data,
          entries,
        );
        return { data, references };
      }),
  };
}

/**
 * The comment writes and their activity, inside one SQLite write transaction. Activity goes through
 * `append`, which records the audit, inbox and live rows in that transaction and publishes after
 * it commits. BEGIN IMMEDIATE holds the write lock, so the issue needs no row lock here.
 */
export function sqliteIssueCommentStore(
  tx: SqliteIssueTransaction,
  member: Member,
  append: AppendSqliteIssueActivity,
): IssueCommentStore {
  const org = member.organisationId;
  const query = commentQueries(sqlite, org);
  return {
    ...sqliteIssueCommentReadStore(tx, member),
    ...projectAccessSqlite(tx),
    lockForWrite: () => Effect.void,
    projectLookup: (organisationId, reference, policy) =>
      lookupProjectSqlite(tx, organisationId, reference, policy),
    activeStatus: (issueId, authorId) =>
      tx
        .select()
        .from(sqlite.comments)
        .where(query.activeStatus(issueId, authorId))
        .pipe(Effect.map(([row]) => row)),
    insertComment: (values) =>
      tx
        .insert(sqlite.comments)
        .values({ ...values, organisationId: org })
        .returning()
        .pipe(Effect.map(([row]) => row)),
    updateComment: (issueId, commentId, change) =>
      tx
        .update(sqlite.comments)
        .set(change)
        .where(query.row(issueId, commentId))
        .returning()
        .pipe(Effect.map(([row]) => row)),
    touchIssue: (issueId) => touchIssueSqlite(tx, org, issueId),
    recordActivity: (activity) => append(activity).pipe(Effect.asVoid),
    recordAudit: (actor, fields) => recordAuditSqlite(tx, actor, fields).pipe(Effect.asVoid),
  };
}

export function issueCommentsSqlite(
  db: SqliteDatabase,
  member: Member,
  reference: string,
  query: CommentQuery,
  root?: string,
) {
  return sqliteReadSnapshot(
    db.transaction((tx) =>
      listCommentsWith(sqliteIssueCommentReadStore(tx, member), member, reference, query, root),
    ),
  );
}

export function getCommentSqlite(
  db: SqliteDatabase,
  member: Member,
  reference: string,
  id: string,
) {
  return sqliteReadSnapshot(
    db.transaction((tx) => getCommentWith(sqliteIssueCommentReadStore(tx, member), reference, id)),
  );
}

export function locateCommentSqlite(db: SqliteDatabase, member: Member, id: string) {
  return sqliteReadSnapshot(
    db.transaction((tx) => locateCommentWith(sqliteIssueCommentReadStore(tx, member), member, id)),
  );
}

export function issueTimelineSqlite(
  db: SqliteDatabase,
  member: Member,
  reference: string,
  query: typeof ActivityQuery.Type,
) {
  return sqliteReadSnapshot(
    db.transaction((tx) =>
      issueTimelineWith(sqliteIssueCommentReadStore(tx, member), member, reference, query),
    ),
  );
}

export function createCommentSqlite(
  activity: SqliteIssueActivity,
  member: Member,
  reference: string,
  payload: typeof CommentInput.Type,
) {
  return activity.withIssueActivity((tx, append) =>
    createCommentWith(sqliteIssueCommentStore(tx, member, append), member, reference, payload),
  );
}

export function setStatusCommentSqlite(
  activity: SqliteIssueActivity,
  member: Member,
  reference: string,
  payload: typeof StatusComment.Type,
) {
  return activity.withIssueActivity((tx, append) =>
    setStatusCommentWith(sqliteIssueCommentStore(tx, member, append), member, reference, payload),
  );
}

export function changeCommentSqlite(
  activity: SqliteIssueActivity,
  member: Member,
  reference: string,
  id: string,
  change: CommentChange,
) {
  return activity.withIssueActivity((tx, append) =>
    changeCommentWith(sqliteIssueCommentStore(tx, member, append), member, reference, id, change),
  );
}
