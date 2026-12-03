import { and, asc, eq } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import { lookupIssueSqlite } from "../issue-lookup/sqlite";
import { projectAccessSqlite } from "../project-access/sqlite";
import { lookupProjectSqlite } from "../project-lookup/sqlite";
import type { IssueRelationWriteStore, RelationEdge } from "./contract";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();

/**
 * The SQLite relation write statements, run in the caller's BEGIN IMMEDIATE transaction. That
 * transaction holds the write lock, so no row lock is taken here.
 */
export function issueRelationWritesSqlite(
  tx: SqliteTransaction,
  organisationId: string,
): IssueRelationWriteStore {
  const org = canonical(organisationId);
  const edgeScope = (edge: RelationEdge) =>
    and(
      eq(sqlite.issueRelations.organisationId, org),
      eq(sqlite.issueRelations.kind, edge.kind),
      eq(sqlite.issueRelations.sourceId, canonical(edge.sourceId)),
      eq(sqlite.issueRelations.targetId, canonical(edge.targetId)),
    );
  return {
    issue: (reference) => lookupIssueSqlite(tx, org, reference),
    ...projectAccessSqlite(tx),
    projectLookup: (organisation, reference, policy) =>
      lookupProjectSqlite(tx, canonical(organisation), reference, policy),
    stateOf: (projectId, stateId) =>
      tx
        .select()
        .from(sqlite.states)
        .where(
          and(
            eq(sqlite.states.organisationId, org),
            eq(sqlite.states.projectId, canonical(projectId)),
            eq(sqlite.states.id, canonical(stateId)),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    duplicateState: (projectId) =>
      tx
        .select()
        .from(sqlite.states)
        .where(
          and(
            eq(sqlite.states.organisationId, org),
            eq(sqlite.states.projectId, canonical(projectId)),
            eq(sqlite.states.type, "duplicate"),
          ),
        )
        .orderBy(asc(sqlite.states.position), asc(sqlite.states.id))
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
          sourceId: canonical(edge.sourceId),
          targetId: canonical(edge.targetId),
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
            eq(sqlite.issueRelations.sourceId, canonical(issueId)),
          ),
        )
        .pipe(Effect.asVoid),
    addDuplicateEdge: (sourceId, targetId) =>
      tx
        .insert(sqlite.issueRelations)
        .values({
          organisationId: org,
          sourceId: canonical(sourceId),
          targetId: canonical(targetId),
          kind: "duplicateOf",
        })
        .pipe(Effect.asVoid),
    setState: (issueId, stateId) =>
      tx
        .update(sqlite.issues)
        .set({ stateId: canonical(stateId) })
        .where(and(eq(sqlite.issues.organisationId, org), eq(sqlite.issues.id, canonical(issueId))))
        .pipe(Effect.asVoid),
  };
}
