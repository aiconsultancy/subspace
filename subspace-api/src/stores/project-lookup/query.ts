import { and, eq, inArray, or, sql } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";
import { projectReference } from "./lookup";

type Projects = typeof postgres.projects | typeof sqlite.projects;
type Users = typeof postgres.users | typeof sqlite.users;

export const projectIdScope = (projects: Projects, organisationId: string, projectId: string) =>
  and(eq(projects.organisationId, organisationId), eq(projects.id, projectId));

export function projectScope(projects: Projects, organisationId: string, reference: string) {
  const named = projectReference(reference);
  return and(
    eq(projects.organisationId, organisationId),
    named.kind === "id" ? eq(projects.id, named.id) : eq(projects.key, named.key),
  );
}

/** The projects that any of the references names, matched as `projectScope` matches one. */
export function projectsScope(
  projects: Projects,
  organisationId: string,
  references: readonly string[],
) {
  const named = references.map(projectReference);
  const ids = named.flatMap((ref) => (ref.kind === "id" ? [ref.id] : []));
  const keys = named.flatMap((ref) => (ref.kind === "key" ? [ref.key] : []));
  // Both sides name the organisation, or SQLite reads all of its projects for a mixed list.
  const organisation = eq(projects.organisationId, organisationId);
  return (
    or(
      ids.length ? and(organisation, inArray(projects.id, ids)) : undefined,
      keys.length ? and(organisation, inArray(projects.key, keys)) : undefined,
    ) ?? sql`false`
  );
}

export const projectLeadJoin = (projects: Projects, users: Users) =>
  and(eq(projects.leadId, users.id), eq(projects.organisationId, users.organisationId));
