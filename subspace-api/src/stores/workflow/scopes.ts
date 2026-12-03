import { and, asc, eq } from "drizzle-orm";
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
  const issueScope = (organisationId: string, projectId: string) =>
    and(eq(issues.organisationId, organisationId), eq(issues.projectId, projectId));
  return {
    stateOrder: [asc(states.position), asc(states.id)],
    stateScope,
    stateRow: (organisationId: string, projectId: string, id: string) =>
      and(stateScope(organisationId, projectId), eq(states.id, id)),
    stateOfType: (organisationId: string, projectId: string, type: StateType) =>
      and(stateScope(organisationId, projectId), eq(states.type, type)),
    projectRow: (organisationId: string, projectId: string) =>
      and(eq(projects.organisationId, organisationId), eq(projects.id, projectId)),
    issueScope,
    issueRow: (organisationId: string, projectId: string, issueId: string) =>
      and(issueScope(organisationId, projectId), eq(issues.id, issueId)),
  };
}

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
export const canonicalId = (id: string) => id.toLowerCase();

export const postgresScopes = workflowScopes(postgres);
export const sqliteScopes = workflowScopes(sqlite);
