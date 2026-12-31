import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { Effect } from "effect";
import { type SqliteDatabase, sqliteReadSnapshot } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import { lookupIssueSqlite } from "../issue-lookup/sqlite";
import { projectAccessSqlite } from "../project-access/sqlite";
import { lookupProjectSqlite } from "../project-lookup/sqlite";
import { canonicalId, sqliteScopes } from "../workflow/scopes";
import { maximumMoveIssues, type MovePlanReads, type MoveProjectRow } from "./contract";
import { issueColumns, issueRow, subtreeIds } from "./issue-row";
import { type MoveQuery, planMoveWith } from "./policy";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

// One parent can already exceed the move limit. Cap each probe in index order.
const joinChildren = (organisationId: string) => sql`
  cross join issues child on child.rowid in (
    select rowid from issues indexed by issues_parent_order_idx
    where organisation_id = ${organisationId} and parent_id = subtree.id
    order by sub_issue_rank, id
    limit ${maximumMoveIssues + 1}
  )
`;

const projectRow = (row: typeof sqlite.projects.$inferSelect): MoveProjectRow => ({
  id: row.id,
  key: row.key,
  name: row.name,
  version: row.version,
  initiativeId: row.initiativeId,
  archived: row.archivedAt !== null,
  nextIssueNumber: row.nextIssueNumber,
  estimateScale: row.estimateScale,
  requireFrontendDesignApproval: row.requireFrontendDesignApproval,
  requiredHumanApprovalTypes: row.requiredHumanApprovalTypes,
});

/**
 * The move plan's reads inside one SQLite transaction. The caller's transaction supplies the
 * isolation: a deferred read snapshot for a preview, or the BEGIN IMMEDIATE write lock for the
 * write, which already holds every row the plan reads. The reads therefore take no further lock.
 */
export function movePlanningSqlite(tx: SqliteTransaction): MovePlanReads {
  return {
    ...projectAccessSqlite(tx),
    issue: (organisationId, reference) =>
      Effect.map(lookupIssueSqlite(tx, canonicalId(organisationId), reference), (row) =>
        row ? issueRow(row) : undefined,
      ),
    lockProjects: () => Effect.void,
    project: (organisationId, reference, policy) =>
      Effect.map(lookupProjectSqlite(tx, canonicalId(organisationId), reference, policy), (found) =>
        found ? projectRow(found.project) : undefined,
      ),
    subtree: (organisationId, rootId) => {
      const org = canonicalId(organisationId);
      const ids = subtreeIds(org, rootId, joinChildren(org));
      return (
        tx
          .select(issueColumns(sqlite.issues))
          // Drive the join from the bounded subtree so each issue is looked up by ID.
          .from(sql`${ids} as picked`)
          .crossJoin(sqlite.issues)
          .where(and(eq(sqlite.issues.organisationId, org), sql`${sqlite.issues.id} = picked.id`))
          .orderBy(asc(sqlite.issues.identifier), asc(sqlite.issues.id))
          .pipe(Effect.map((rows) => rows.map(issueRow)))
      );
    },
    states: (organisationId, projectIds) =>
      tx
        .select({
          id: sqlite.states.id,
          projectId: sqlite.states.projectId,
          name: sqlite.states.name,
          type: sqlite.states.type,
        })
        .from(sqlite.states)
        .where(
          and(
            eq(sqlite.states.organisationId, canonicalId(organisationId)),
            inArray(sqlite.states.projectId, projectIds.map(canonicalId)),
          ),
        )
        .orderBy(...sqliteScopes.stateOrder),
  };
}

/** The plan inside the caller's write transaction, which must have begun with BEGIN IMMEDIATE. */
export function planMoveSqlite(
  tx: SqliteTransaction,
  member: Member,
  reference: string,
  input: MoveQuery,
) {
  return planMoveWith(movePlanningSqlite(tx), member, reference, input, true);
}

/** The preview in a read-only snapshot, which takes no write lock. */
export function previewMoveSqlite(
  db: SqliteDatabase,
  member: Member,
  reference: string,
  input: MoveQuery,
) {
  return sqliteReadSnapshot(
    db.transaction((tx) => planMoveWith(movePlanningSqlite(tx), member, reference, input, false)),
  );
}
