import { and, eq } from "drizzle-orm";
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

export const projectLeadJoin = (projects: Projects, users: Users) =>
  and(eq(projects.leadId, users.id), eq(projects.organisationId, users.organisationId));
