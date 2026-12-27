import { and, eq, isNull, or } from "drizzle-orm";
import { column } from "../../db/column";
import type * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import type * as postgres from "../../schema";
import type { InitiativePolicy } from "../initiative-access/policy";
import { visibleProjectFilter } from "../initiative-access/query";

type Tables = Pick<typeof postgres | typeof sqlite, "documentTemplates" | "projects">;

/** The organisation's templates and, unless `projectId` is null, those of one or every project. */
export function templateQueries<S extends Tables>(
  schema: S,
  { organisationId }: Member,
  policy: InitiativePolicy | null,
) {
  const templates = column(schema, "documentTemplates");
  const projects = column(schema, "projects");
  const visible = and(
    eq(templates.organisationId, organisationId),
    policy
      ? or(
          isNull(templates.projectId),
          visibleProjectFilter(policy, projects.id, projects.initiativeId),
        )
      : undefined,
  );
  return {
    project: {
      id: column(projects, "id"),
      leadId: column(projects, "leadId"),
      initiativeId: column(projects, "initiativeId"),
      archivedAt: column(projects, "archivedAt"),
    },
    projectJoin: and(
      eq(projects.organisationId, templates.organisationId),
      eq(projects.id, templates.projectId),
    ),
    byId: (id: string) => and(visible, eq(templates.id, id)),
    inHome: (projectId?: string | null) =>
      and(
        visible,
        projectId === undefined
          ? undefined
          : or(
              isNull(templates.projectId),
              projectId ? eq(templates.projectId, projectId) : undefined,
            ),
      ),
  };
}
