import { and, eq, type SQL } from "drizzle-orm";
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
  const targets = (statement: SQL) =>
    db
      .execute<{ targetId: string }>(statement, "objects")
      .pipe(Effect.map((rows) => rows.map(({ targetId }) => targetId)));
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
    deleteEdge: (edge) =>
      Effect.map(targets(mutations.deleteEdge(edge)), ({ length }) => length > 0),
    addEdge: (edge) => Effect.map(targets(mutations.addEdge(edge)), ({ length }) => length > 0),
    deleteDuplicateEdges: (issueId) => targets(mutations.deleteDuplicateEdges(issueId)),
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
