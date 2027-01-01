import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import { type Database } from "../../db";
import { issueRelations, issues, states } from "../../schema";
import { lookupIssuePostgres } from "../issue-lookup/postgres";
import { projectAccessPostgres } from "../project-access/postgres";
import { lookupProjectPostgres } from "../project-lookup/postgres";
import { postgresScopes } from "../workflow/scopes";
import type { IssueRelationWriteStore } from "./contract";
import { relationMutations } from "./mutations";

type Db = (typeof Database)["Service"];

/** The PostgreSQL relation write statements. The caller's transaction supplies the lock and snapshot. */
export function issueRelationWritesPostgres(
  db: Db,
  organisationId: string,
): IssueRelationWriteStore {
  const mutations = relationMutations(issueRelations, organisationId);
  return {
    issue: (reference) => lookupIssuePostgres(db, organisationId, reference),
    ...projectAccessPostgres(db),
    projectLookup: (organisation, reference, policy) =>
      lookupProjectPostgres(db, organisation, reference, policy),
    stateOf: (projectId, stateId) =>
      db
        .select()
        .from(states)
        .where(postgresScopes.stateRow(organisationId, projectId, stateId))
        .pipe(Effect.map(([row]) => row)),
    duplicateState: (projectId) =>
      db
        .select()
        .from(states)
        .where(postgresScopes.stateOfType(organisationId, projectId, "duplicate"))
        .orderBy(...postgresScopes.stateOrder)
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
    deleteEdge: (edge) => db.execute(mutations.deleteEdge(edge), "objects").pipe(Effect.asVoid),
    addEdge: (edge) => db.execute(mutations.addEdge(edge), "objects").pipe(Effect.asVoid),
    deleteDuplicateEdges: (issueId) =>
      db
        .execute<{ targetId: string }>(mutations.deleteDuplicateEdges(issueId), "objects")
        .pipe(Effect.map((rows) => rows.map(({ targetId }) => targetId))),
    addDuplicateEdge: (sourceId, targetId) =>
      db.execute(mutations.addDuplicateEdge(sourceId, targetId), "objects").pipe(Effect.asVoid),
    setState: (issueId, stateId) =>
      db
        .update(issues)
        .set({ stateId })
        .where(and(eq(issues.organisationId, organisationId), eq(issues.id, issueId)))
        .pipe(Effect.asVoid),
  };
}
