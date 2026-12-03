import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import { lookupIssueSqlite } from "../issue-lookup/sqlite";
import { projectAccessSqlite } from "../project-access/sqlite";
import { lookupProjectSqlite } from "../project-lookup/sqlite";
import { canonicalId, sqliteScopes } from "../workflow/scopes";
import type { IssueRelationWriteStore, RelationEdge } from "./contract";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

/**
 * The SQLite relation write statements, run in the caller's BEGIN IMMEDIATE transaction. That
 * transaction holds the write lock, so no row lock is taken here.
 */
export function issueRelationWritesSqlite(
  tx: SqliteTransaction,
  organisationId: string,
): IssueRelationWriteStore {
  const org = canonicalId(organisationId);
  const edgeScope = (edge: RelationEdge) =>
    and(
      eq(sqlite.issueRelations.organisationId, org),
      eq(sqlite.issueRelations.kind, edge.kind),
      eq(sqlite.issueRelations.sourceId, canonicalId(edge.sourceId)),
      eq(sqlite.issueRelations.targetId, canonicalId(edge.targetId)),
    );
  return {
    issue: (reference) => lookupIssueSqlite(tx, org, reference),
    ...projectAccessSqlite(tx),
    projectLookup: (organisation, reference, policy) =>
      lookupProjectSqlite(tx, canonicalId(organisation), reference, policy),
    stateOf: (projectId, stateId) =>
      tx
        .select()
        .from(sqlite.states)
        .where(sqliteScopes.stateRow(org, projectId, stateId))
        .pipe(Effect.map(([row]) => row)),
    duplicateState: (projectId) =>
      tx
        .select()
        .from(sqlite.states)
        .where(sqliteScopes.stateOfType(org, projectId, "duplicate"))
        .orderBy(...sqliteScopes.stateOrder)
        .limit(1)
        .pipe(Effect.map(([row]) => row)),
    duplicateEdges: () =>
      tx
        .select()
        .from(sqlite.issueRelations)
        .where(
          and(
            eq(sqlite.issueRelations.organisationId, org),
            eq(sqlite.issueRelations.kind, "duplicateOf"),
          ),
        ),
    deleteEdge: (edge) =>
      tx.delete(sqlite.issueRelations).where(edgeScope(edge)).pipe(Effect.asVoid),
    addEdge: (edge) =>
      tx
        .insert(sqlite.issueRelations)
        .values({
          organisationId: org,
          kind: edge.kind,
          sourceId: canonicalId(edge.sourceId),
          targetId: canonicalId(edge.targetId),
        })
        .onConflictDoNothing()
        .pipe(Effect.asVoid),
    deleteDuplicateEdges: (issueId) =>
      tx
        .delete(sqlite.issueRelations)
        .where(
          and(
            eq(sqlite.issueRelations.organisationId, org),
            eq(sqlite.issueRelations.kind, "duplicateOf"),
            eq(sqlite.issueRelations.sourceId, canonicalId(issueId)),
          ),
        )
        .pipe(Effect.asVoid),
    addDuplicateEdge: (sourceId, targetId) =>
      tx
        .insert(sqlite.issueRelations)
        .values({
          organisationId: org,
          sourceId: canonicalId(sourceId),
          targetId: canonicalId(targetId),
          kind: "duplicateOf",
        })
        .pipe(Effect.asVoid),
    setState: (issueId, stateId) =>
      tx
        .update(sqlite.issues)
        .set({ stateId: canonicalId(stateId) })
        .where(
          and(eq(sqlite.issues.organisationId, org), eq(sqlite.issues.id, canonicalId(issueId))),
        )
        .pipe(Effect.asVoid),
  };
}
