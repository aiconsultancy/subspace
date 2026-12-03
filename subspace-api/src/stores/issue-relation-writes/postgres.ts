import { and, asc, eq } from "drizzle-orm";
import { Effect } from "effect";
import { type Database } from "../../db";
import { issueRelations, issues, states } from "../../schema";
import { lookupIssuePostgres } from "../issue-lookup/postgres";
import { projectAccessPostgres } from "../project-access/postgres";
import { lookupProjectPostgres } from "../project-lookup/postgres";
import type { IssueRelationWriteStore, RelationEdge } from "./contract";

type Db = (typeof Database)["Service"];

/** The PostgreSQL relation write statements. The caller's transaction supplies the lock and snapshot. */
export function issueRelationWritesPostgres(
  db: Db,
  organisationId: string,
): IssueRelationWriteStore {
  const edgeScope = (edge: RelationEdge) =>
    and(
      eq(issueRelations.organisationId, organisationId),
      eq(issueRelations.kind, edge.kind),
      eq(issueRelations.sourceId, edge.sourceId),
      eq(issueRelations.targetId, edge.targetId),
    );
  return {
    issue: (reference) => lookupIssuePostgres(db, organisationId, reference),
    ...projectAccessPostgres(db),
    projectLookup: (organisation, reference, policy) =>
      lookupProjectPostgres(db, organisation, reference, policy),
    stateOf: (projectId, stateId) =>
      db
        .select()
        .from(states)
        .where(
          and(
            eq(states.organisationId, organisationId),
            eq(states.projectId, projectId),
            eq(states.id, stateId),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    duplicateState: (projectId) =>
      db
        .select()
        .from(states)
        .where(
          and(
            eq(states.organisationId, organisationId),
            eq(states.projectId, projectId),
            eq(states.type, "duplicate"),
          ),
        )
        .orderBy(asc(states.position), asc(states.id))
        .limit(1)
        .pipe(Effect.map(([row]) => row)),
    duplicateEdges: () =>
      db
        .select()
        .from(issueRelations)
        .where(
          and(
            eq(issueRelations.organisationId, organisationId),
            eq(issueRelations.kind, "duplicateOf"),
          ),
        ),
    deleteEdge: (edge) => db.delete(issueRelations).where(edgeScope(edge)).pipe(Effect.asVoid),
    addEdge: (edge) =>
      db
        .insert(issueRelations)
        .values({ organisationId, ...edge })
        .onConflictDoNothing()
        .pipe(Effect.asVoid),
    deleteDuplicateEdges: (issueId) =>
      db
        .delete(issueRelations)
        .where(
          and(
            eq(issueRelations.organisationId, organisationId),
            eq(issueRelations.kind, "duplicateOf"),
            eq(issueRelations.sourceId, issueId),
          ),
        )
        .pipe(Effect.asVoid),
    addDuplicateEdge: (sourceId, targetId) =>
      db
        .insert(issueRelations)
        .values({ organisationId, sourceId, targetId, kind: "duplicateOf" })
        .pipe(Effect.asVoid),
    setState: (issueId, stateId) =>
      db
        .update(issues)
        .set({ stateId })
        .where(and(eq(issues.organisationId, organisationId), eq(issues.id, issueId)))
        .pipe(Effect.asVoid),
  };
}
