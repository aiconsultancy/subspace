import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import { Effect } from "effect";
import { type SqliteDatabase, sqliteReadSnapshot } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import { lookupIssueSqlite } from "../issue-lookup/sqlite";
import { projectAccessSqlite } from "../project-access/sqlite";
import { lookupProjectSqlite } from "../project-lookup/sqlite";
import { canonicalId, sqliteScopes } from "../workflow/scopes";
import { maximumMoveIssues, type MovePlanReads, type MoveProjectRow } from "./contract";
import { issueColumns, issueRow } from "./issue-row";
import { type MoveQuery, planMoveWith } from "./policy";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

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
    subtree: Effect.fnUntraced(function* (organisationId, rootId) {
      const org = canonicalId(organisationId);
      const { issues } = sqlite;
      const ids = [rootId];
      let level = [rootId];
      while (level.length && ids.length <= maximumMoveIssues) {
        // Each issue has one parent, so only the root can be reached twice.
        const children = yield* tx
          .select({ id: sql<string>`${issues.id}` })
          .from(sql`${issues} indexed by issues_parent_order_idx`)
          .where(
            and(
              eq(issues.organisationId, org),
              inArray(issues.parentId, level),
              ne(issues.id, rootId),
            ),
          )
          .limit(maximumMoveIssues + 1 - ids.length);
        level = children.map(({ id }) => id);
        ids.push(...level);
      }
      const rows = yield* (
        tx
          .select(issueColumns(issues))
          // Drive the join from the bounded list to look up each issue by ID.
          .from(sql`json_each(${JSON.stringify(ids)}) as picked`)
          .crossJoin(issues)
          .where(and(eq(issues.organisationId, org), sql`${issues.id} = picked.value`))
          .orderBy(asc(issues.identifier), asc(issues.id))
      );
      return rows.map(issueRow);
    }),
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
