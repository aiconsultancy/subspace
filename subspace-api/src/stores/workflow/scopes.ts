import { and, asc, eq, sql, type SQL } from "drizzle-orm";
import * as sqlite from "../../db/sqlite-schema";
import * as postgres from "../../schema";

type StateType = (typeof postgres.stateTypes)[number];

type Tables = {
  readonly states: typeof postgres.states | typeof sqlite.states;
  readonly projects: typeof postgres.projects | typeof sqlite.projects;
  readonly issues: typeof postgres.issues | typeof sqlite.issues;
};

/** The native columns bind the IDs for each backend. */
function workflowScopes({ states, projects, issues }: Tables) {
  const stateScope = (organisationId: string, projectId: string) =>
    and(eq(states.organisationId, organisationId), eq(states.projectId, projectId));
  const stateRow = (organisationId: string, projectId: string, id: string) =>
    and(stateScope(organisationId, projectId), eq(states.id, id));
  const issueScope = (organisationId: string, projectId: string) =>
    and(eq(issues.organisationId, organisationId), eq(issues.projectId, projectId));
  const issueRow = (organisationId: string, projectId: string, issueId: string) =>
    and(issueScope(organisationId, projectId), eq(issues.id, issueId));
  return {
    stateOrder: [asc(states.position), asc(states.id)],
    stateScope,
    stateRow,
    stateOfType: (organisationId: string, projectId: string, type: StateType) =>
      and(stateScope(organisationId, projectId), eq(states.type, type)),
    projectRow: (organisationId: string, projectId: string) =>
      and(eq(projects.organisationId, organisationId), eq(projects.id, projectId)),
    issueScope,
    issueRow,
    vacateStatePositions: (organisationId: string, projectId: string) => sql`
      update ${states} set ${sql.identifier(states.position.name)} = -${states.position} - 1
      where ${stateScope(organisationId, projectId)}
    `,
    removeState: (organisationId: string, projectId: string, id: string) =>
      sql`delete from ${states} where ${stateRow(organisationId, projectId, id)}`,
    setIssueEstimate: (
      organisationId: string,
      projectId: string,
      id: string,
      estimate: number,
      clock: SQL,
    ) => sql`
      update ${issues} set ${sql.identifier(issues.estimate.name)} = ${sql.param(estimate, issues.estimate)},
        ${sql.identifier(issues.version.name)} = ${issues.version} + 1,
        ${sql.identifier(issues.updatedAt.name)} = ${clock},
        ${sql.identifier(issues.lastActivityAt.name)} = ${clock}
      where ${issueRow(organisationId, projectId, id)}
    `,
  };
}

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
export const canonicalId = (id: string) => id.toLowerCase();

export const postgresScopes = workflowScopes(postgres);
export const sqliteScopes = workflowScopes(sqlite);
