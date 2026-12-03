import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { Effect } from "effect";
import { sqliteReadSnapshot, type SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import type { CommentInput } from "../../issue-contract";
import { scopeWorkReferencesWith } from "../../work-references";
import {
  lookupReadableIssueSqlite,
  sqliteInitiativeAuthorisation,
} from "../initiative-access/sqlite";
import { localMediaSqlite } from "../issue-media/sqlite";
import { mentionPeopleSqlite } from "../mention-people/sqlite";
import {
  type IssueActivityPublisher,
  type SqliteIssueTransaction,
  withSqliteIssueActivity,
} from "../issue-activity/sqlite";
import { projectAccessSqlite } from "../project-access/sqlite";
import { lookupProjectSqlite } from "../project-lookup/sqlite";
import { sqliteWorkReferenceStore } from "../work-references/sqlite";
import type { IssueCommentReadStore, IssueCommentStore } from "./contract";
import {
  changeCommentWith,
  type CommentChange,
  type CommentQuery,
  createCommentWith,
  getCommentWith,
  issueTimelineWith,
  listCommentsWith,
  locateCommentWith,
} from "./policy";

type AppendActivity = Parameters<Parameters<typeof withSqliteIssueActivity>[2]>[1];

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();
const optionalCanonical = (id: string | null | undefined) =>
  id === null || id === undefined ? id : canonical(id);

/** The SQLite comment reads, inside the caller's transaction. */
export function sqliteIssueCommentReadStore(
  tx: SqliteIssueTransaction,
  member: Member,
): IssueCommentReadStore {
  const org = canonical(member.organisationId);
  const { scoped } = sqliteInitiativeAuthorisation(tx);
  return {
    issueByReference: (reference) =>
      Effect.flatMap(scoped(member), (policy) =>
        lookupReadableIssueSqlite(tx, member, policy, reference),
      ),
    commentRows: (issueId, commentId) =>
      tx
        .select({ comment: sqlite.comments, author: sqlite.users })
        .from(sqlite.comments)
        .innerJoin(
          sqlite.users,
          and(eq(sqlite.users.organisationId, org), eq(sqlite.users.id, sqlite.comments.authorId)),
        )
        .where(
          and(
            eq(sqlite.comments.organisationId, org),
            issueId ? eq(sqlite.comments.issueId, canonical(issueId)) : undefined,
            commentId ? eq(sqlite.comments.id, canonical(commentId)) : undefined,
          ),
        ),
    rootComment: (issueId, commentId) =>
      tx
        .select()
        .from(sqlite.comments)
        .where(
          and(
            eq(sqlite.comments.organisationId, org),
            eq(sqlite.comments.issueId, canonical(issueId)),
            eq(sqlite.comments.id, canonical(commentId)),
            isNull(sqlite.comments.parentCommentId),
            isNull(sqlite.comments.deletedAt),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    replyCount: (issueId, rootId) =>
      tx
        .select({ count: sql<number>`count(*)` })
        .from(sqlite.comments)
        .where(
          and(
            eq(sqlite.comments.organisationId, org),
            eq(sqlite.comments.issueId, canonical(issueId)),
            eq(sqlite.comments.parentCommentId, canonical(rootId)),
          ),
        )
        .pipe(Effect.map(([row]) => row?.count ?? 0)),
    mentionPeople: (ids) => mentionPeopleSqlite(tx, org, [...ids]),
    media: (issueId, body, strict) => localMediaSqlite(tx, member, issueId, body, strict),
    timeline: (issueId) =>
      tx
        .select({ event: sqlite.issueActivity, actor: sqlite.users })
        .from(sqlite.issueActivity)
        .leftJoin(
          sqlite.users,
          and(
            eq(sqlite.users.organisationId, org),
            eq(sqlite.users.id, sqlite.issueActivity.actorId),
          ),
        )
        .where(
          and(
            eq(sqlite.issueActivity.organisationId, org),
            eq(sqlite.issueActivity.issueId, canonical(issueId)),
          ),
        ),
    visibleTimelineData: (projectId, entries) =>
      Effect.flatMap(scoped(member), (policy) =>
        scopeWorkReferencesWith(
          sqliteWorkReferenceStore(tx),
          member,
          policy,
          entries.map(({ event }) => ({ projectId, data: event.data })),
        ),
      ),
    decisionRefs: (ids) =>
      tx
        .select({
          id: sqlite.decisions.id,
          title: sqlite.decisions.title,
          status: sqlite.decisions.status,
        })
        .from(sqlite.decisions)
        .where(
          and(
            eq(sqlite.decisions.organisationId, org),
            inArray(sqlite.decisions.id, ids.map(canonical)),
          ),
        ),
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
  append: AppendActivity,
): IssueCommentStore {
  const org = canonical(member.organisationId);
  return {
    ...sqliteIssueCommentReadStore(tx, member),
    ...projectAccessSqlite(tx),
    projectLookup: (organisationId, reference, policy) =>
      lookupProjectSqlite(tx, canonical(organisationId), reference, policy),
    insertComment: (values) =>
      tx
        .insert(sqlite.comments)
        .values({
          ...values,
          organisationId: org,
          issueId: canonical(values.issueId),
          authorId: canonical(values.authorId),
          parentCommentId: optionalCanonical(values.parentCommentId),
        })
        .returning()
        .pipe(Effect.map(([row]) => row)),
    updateComment: (issueId, commentId, change) =>
      tx
        .update(sqlite.comments)
        .set({ ...change, resolvedById: optionalCanonical(change.resolvedById) })
        .where(
          and(
            eq(sqlite.comments.organisationId, org),
            eq(sqlite.comments.issueId, canonical(issueId)),
            eq(sqlite.comments.id, canonical(commentId)),
          ),
        )
        .returning()
        .pipe(Effect.map(([row]) => row)),
    touchIssue: (issueId) =>
      tx
        .update(sqlite.issues)
        .set({
          lastActivityAt: sql`max(${sqlite.issues.lastActivityAt}, ${sqlite.epochMilliseconds})`,
        })
        .where(and(eq(sqlite.issues.organisationId, org), eq(sqlite.issues.id, canonical(issueId))))
        .pipe(Effect.asVoid),
    recordActivity: (activity) => append(activity).pipe(Effect.asVoid),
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
  query: CommentQuery,
) {
  return sqliteReadSnapshot(
    db.transaction((tx) =>
      issueTimelineWith(sqliteIssueCommentReadStore(tx, member), member, reference, query),
    ),
  );
}

export function createCommentSqlite(
  db: SqliteDatabase,
  publish: IssueActivityPublisher,
  member: Member,
  reference: string,
  payload: typeof CommentInput.Type,
) {
  return withSqliteIssueActivity(db, publish, (tx, append) =>
    createCommentWith(sqliteIssueCommentStore(tx, member, append), member, reference, payload),
  );
}

export function changeCommentSqlite(
  db: SqliteDatabase,
  publish: IssueActivityPublisher,
  member: Member,
  reference: string,
  id: string,
  change: CommentChange,
) {
  return withSqliteIssueActivity(db, publish, (tx, append) =>
    changeCommentWith(sqliteIssueCommentStore(tx, member, append), member, reference, id, change),
  );
}
