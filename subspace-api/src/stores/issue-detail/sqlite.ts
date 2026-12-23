import { and, eq, inArray, isNull } from "drizzle-orm";
import { Effect } from "effect";
import { type SqliteDatabase, sqliteReadSnapshot } from "../../db/sqlite";
import { issueRelations, issueSubscriptions, issues, projects } from "../../db/sqlite-schema";
import type { RelationQuery } from "../../issue-contract";
import type { Member } from "../../identity";
import type { InitiativePolicy } from "../../initiative-policy";
import { cursorAnchor } from "../../paging";
import { problem } from "../../problems";
import { readHumanApprovalStatusWith } from "../human-approvals/policy";
import { humanApprovalReadsSqlite } from "../human-approvals/sqlite";
import type { SqliteIssueTransaction } from "../issue-activity/sqlite";
import { readIssueSqlite, readableIssuesSqlite } from "../issue-list/references";
import { issueCursorScope } from "../issue-page/cursor";
import { issuePageSqlite, joinedIssuesSqlite } from "../issue-page/sqlite";
import { selectLinkedRelationsSqlite } from "../issue-relations/sqlite";
import { relationFilters } from "../issue-relations/selection";
import { duplicateTargetQuery } from "../issue-relations/query";
import { issueSnapshotSqlite } from "../issue-snapshot/sqlite";
import { issueRowsByIdSqlite } from "../issue-summary/sqlite";
import { lookupProjectSqlite } from "../project-lookup/sqlite";
import { todoDtosWith } from "../todos/policy";
import { sqliteTodoReadStore } from "../todos/sqlite";
import {
  lookupReadableIssueSqlite,
  sqliteInitiativeAuthorisation,
} from "../initiative-access/sqlite";
import { visibleProjectFilter } from "../initiative-access/query";
import {
  issueDetailDto,
  issueDetailRelationsLimit,
  linkedRelationPage,
  visibleApprovalStatus,
} from "./response";

/**
 * One issue's detail on the caller's transaction, which it does not open. Reads in that
 * transaction see one snapshot and any writes made earlier in it.
 */
export function issueDetailSqlite(tx: SqliteIssueTransaction, member: Member, id: string) {
  return Effect.gen(function* () {
    const org = member.organisationId;
    // SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
    const issueId = id.toLowerCase();
    const policy = yield* sqliteInitiativeAuthorisation(tx).scoped(member);
    const readable = visibleProjectFilter(policy, projects.id, projects.initiativeId);
    const [row] = yield* joinedIssuesSqlite(tx, org).where(
      and(eq(issues.organisationId, org), readable, eq(issues.id, issueId)),
    );
    if (!row) return yield* Effect.fail(problem(404, "Issue not found."));
    const issue = row.issue;
    const [duplicateLink] = yield* tx.all<{ id: string }>(
      duplicateTargetQuery({ issueRelations }, org, issueId),
    );
    const linkedIds = [issue.parentId, duplicateLink?.id].filter((target): target is string =>
      Boolean(target),
    );
    const linked = linkedIds.length
      ? yield* joinedIssuesSqlite(tx, org).where(
          and(eq(issues.organisationId, org), readable, inArray(issues.id, linkedIds)),
        )
      : [];
    const filters = { parent: id, order: "manual" } as const;
    const children = yield* issuePageSqlite(
      tx,
      org,
      and(readable, eq(issues.parentId, issueId), isNull(issues.archivedAt)),
      issueCursorScope(member, filters),
    );
    const snapshot = yield* issueSnapshotSqlite(tx, member, [row, ...children.items], row);
    const todos = sqliteTodoReadStore(tx);
    const [subscription] = yield* tx
      .select({
        subscribed: issueSubscriptions.subscribed,
        explicitChoice: issueSubscriptions.explicitChoice,
      })
      .from(issueSubscriptions)
      .where(
        and(
          eq(issueSubscriptions.organisationId, org),
          eq(issueSubscriptions.issueId, issueId),
          eq(issueSubscriptions.userId, member.id),
        ),
      )
      .limit(1);
    return issueDetailDto(row, { rows: linked, duplicateId: duplicateLink?.id }, children, {
      snapshot,
      todos: yield* todoDtosWith(todos, org, yield* todos.rows(org, issueId)),
      relations: yield* relationPageSqlite(tx, member, policy, issueId, {
        limit: issueDetailRelationsLimit,
      }),
      subscription,
    });
  });
}

export function getIssueSqlite(db: SqliteDatabase, member: Member, reference: string) {
  return sqliteReadSnapshot(
    db.transaction((tx) =>
      Effect.gen(function* () {
        const org = member.organisationId;
        const issue = yield* readIssueSqlite(tx, member, reference);
        const detail = yield* issueDetailSqlite(tx, member, issue.id);
        if (issue.type !== "issue") return { ...detail, humanApproval: undefined };
        const project = yield* lookupProjectSqlite(tx, org, issue.projectId);
        if (!project) return yield* Effect.fail(problem(404, "Project not found."));
        const approval = yield* readHumanApprovalStatusWith(
          humanApprovalReadsSqlite(tx, member),
          issue,
          project.project,
        );
        return { ...detail, humanApproval: visibleApprovalStatus(approval) };
      }),
    ),
  );
}

function relationPageSqlite(
  tx: SqliteIssueTransaction,
  member: Member,
  policy: InitiativePolicy | null,
  issueId: string,
  query: typeof RelationQuery.Type,
) {
  return Effect.gen(function* () {
    const org = member.organisationId;
    const filters = relationFilters(query);
    const scope = { org, relations: issueId, ...filters };
    const anchor = yield* cursorAnchor(scope, query.cursor);
    const limit = query.limit ?? 50;
    const linked = yield* selectLinkedRelationsSqlite(tx, {
      ...filters,
      organisationId: org,
      issueId,
      anchor,
      limit: limit + 1,
      visible: readableIssuesSqlite(member, policy),
    });
    return yield* linkedRelationPage(scope, linked, limit, (ids) =>
      issueRowsByIdSqlite(tx, member, ids, policy),
    );
  });
}

/** One page of an issue's linked issues, read in a deferred snapshot that this function opens. */
export function listRelationsSqlite(
  db: SqliteDatabase,
  member: Member,
  reference: string,
  query: typeof RelationQuery.Type,
) {
  return sqliteReadSnapshot(
    db.transaction((tx) =>
      Effect.gen(function* () {
        const policy = yield* sqliteInitiativeAuthorisation(tx).scoped(member);
        const issue = yield* lookupReadableIssueSqlite(tx, member, policy, reference);
        if (!issue) return yield* Effect.fail(problem(404, "Issue not found."));
        return yield* relationPageSqlite(tx, member, policy, issue.id, query);
      }),
    ),
  );
}
