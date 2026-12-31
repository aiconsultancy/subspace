import { and, asc, eq, inArray } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { issues, projects, states } from "../../schema";
import { projectAccessPostgres } from "../project-access/postgres";
import { lookupIssuePostgres } from "../issue-lookup/postgres";
import { lookupProjectPostgres } from "../project-lookup/postgres";
import { postgresScopes } from "../workflow/scopes";
import type { MovePlanReads, MoveProjectRow } from "./contract";
import { issueColumns, issueRow, subtreeIds } from "./issue-row";

const projectRow = (row: typeof projects.$inferSelect): MoveProjectRow => ({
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

export function movePlanningPostgres(db: EffectPgDatabase): MovePlanReads {
  return {
    ...projectAccessPostgres(db),
    issue: (organisationId, reference) =>
      Effect.map(lookupIssuePostgres(db, organisationId, reference), (row) =>
        row ? issueRow(row) : undefined,
      ),
    lockProjects: (organisationId, projectIds) =>
      db
        .select({ id: projects.id })
        .from(projects)
        .where(and(eq(projects.organisationId, organisationId), inArray(projects.id, projectIds)))
        .orderBy(asc(projects.id))
        .for("update")
        .pipe(Effect.asVoid),
    project: (organisationId, reference, policy) =>
      Effect.map(lookupProjectPostgres(db, organisationId, reference, policy), (found) =>
        found ? projectRow(found.project) : undefined,
      ),
    subtree: (organisationId, rootId, lock) =>
      Effect.gen(function* () {
        const query = db
          .select(issueColumns(issues))
          .from(issues)
          .where(
            and(
              eq(issues.organisationId, organisationId),
              inArray(issues.id, subtreeIds(organisationId, rootId)),
            ),
          )
          .orderBy(asc(issues.identifier), asc(issues.id));
        const rows = lock ? yield* query.for("update") : yield* query;
        return rows.map(issueRow);
      }),
    states: (organisationId, projectIds) =>
      db
        .select({
          id: states.id,
          projectId: states.projectId,
          name: states.name,
          type: states.type,
        })
        .from(states)
        .where(
          and(eq(states.organisationId, organisationId), inArray(states.projectId, projectIds)),
        )
        .orderBy(...postgresScopes.stateOrder),
  };
}
