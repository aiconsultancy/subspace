import { and, eq, inArray, isNull } from "drizzle-orm";
import { Effect } from "effect";
import { type SqliteDatabase, sqliteReadSnapshot } from "../../db/sqlite";
import { issueRelations, issues, projects } from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import { cursorAnchor } from "../../paging";
import { problem } from "../../problems";
import { readHumanApprovalStatusWith } from "../human-approvals/policy";
import { humanApprovalReadsSqlite } from "../human-approvals/sqlite";
import type { SqliteIssueTransaction } from "../issue-activity/sqlite";
import { readIssueSqlite, readableIssuesSqlite } from "../issue-list/references";
import { issueCursorScope } from "../issue-page/cursor";
import { issuePageSqlite, joinedIssuesSqlite } from "../issue-page/sqlite";
import { selectLinkedRelationsSqlite } from "../issue-relations/sqlite";
import { issueSnapshotSqlite } from "../issue-snapshot/sqlite";
import { issueRowsByIdSqlite } from "../issue-summary/sqlite";
import { lookupProjectSqlite } from "../project-lookup/sqlite";
import { todoDtosWith } from "../todos/policy";
import { sqliteTodoReadStore } from "../todos/sqlite";
import { sqliteInitiativeAuthorisation } from "../initiative-access/sqlite";
import { visibleProjectFilter } from "../initiative-access/query";
import { issueDetailDto, linkedRelationPage, visibleApprovalStatus } from "./response";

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
    const readable = visibleProjectFilter(policy, projects.initiativeId);
    const [row] = yield* joinedIssuesSqlite(tx, org).where(
      and(eq(issues.organisationId, org), readable, eq(issues.id, issueId)),
    );
    if (!row) return yield* Effect.fail(problem(404, "Issue not found."));
    const issue = row.issue;
    const [duplicateLink] = yield* tx
      .select({ id: issueRelations.targetId })
      .from(issueRelations)
      .where(
        and(
          eq(issueRelations.organisationId, org),
          eq(issueRelations.kind, "duplicateOf"),
          eq(issueRelations.sourceId, issueId),
        ),
      )
      .limit(1);
    const linkedIds = [issue.parentId, duplicateLink?.id].filter((target): target is string =>
      Boolean(target),
    );
    const linked = linkedIds.length
      ? yield* joinedIssuesSqlite(tx, org).where(
          and(eq(issues.organisationId, org), readable, inArray(issues.id, linkedIds)),
        )
      : [];
    const parent = linked.find(({ issue: target }) => target.id === issue.parentId);
    const duplicate = linked.find(({ issue: target }) => target.id === duplicateLink?.id);
    const filters = { parent: id, order: "manual" } as const;
    const children = yield* issuePageSqlite(
      tx,
      org,
      and(readable, eq(issues.parentId, issueId), isNull(issues.archivedAt)),
      issueCursorScope(member, filters),
      filters.order,
    );
    const snapshot = yield* issueSnapshotSqlite(tx, member, [row, ...children.items], row);
    const todos = sqliteTodoReadStore(tx);
    return issueDetailDto(row, { parent, duplicate }, children, {
      snapshot,
      todos: yield* todoDtosWith(todos, org, yield* todos.rows(org, issueId)),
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

/** One page of an issue's linked issues, read in a deferred snapshot that this function opens. */
export function listRelationsSqlite(
  db: SqliteDatabase,
  member: Member,
  reference: string,
  query: { readonly limit?: number; readonly cursor?: string },
) {
  return sqliteReadSnapshot(
    db.transaction((tx) =>
      Effect.gen(function* () {
        const org = member.organisationId;
        const issue = yield* readIssueSqlite(tx, member, reference);
        const policy = yield* sqliteInitiativeAuthorisation(tx).scoped(member);
        const scope = { org, relations: issue.id };
        const anchor = yield* cursorAnchor(scope, query.cursor);
        const limit = query.limit ?? 50;
        const linked = yield* selectLinkedRelationsSqlite(tx, {
          organisationId: org,
          issueId: issue.id,
          anchor,
          limit: limit + 1,
          visible: readableIssuesSqlite(member, policy),
        });
        return yield* linkedRelationPage(scope, linked, limit, (ids) =>
          issueRowsByIdSqlite(tx, member, ids),
        );
      }),
    ),
  );
}
