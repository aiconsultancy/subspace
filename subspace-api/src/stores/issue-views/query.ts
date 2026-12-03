import { and, eq, inArray, or, type AnyColumn, type SQL } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import type * as postgres from "../../schema";

type ViewTable = typeof postgres.issueViews | typeof sqlite.issueViews;
type PeopleTable = typeof postgres.users | typeof sqlite.users;
type ReferenceTable = {
  readonly id: AnyColumn;
  readonly organisationId: AnyColumn;
};
type ReferenceWindow = {
  readonly organisationId: string;
  readonly ids: string[];
  readonly visible?: SQL;
};

/** Labels have no project scope. Only state references also narrow to a selected project. */
export function referenceScope(
  table: ReferenceTable,
  scope: ReferenceWindow,
  project?: AnyColumn,
  projectId?: string,
) {
  return and(
    eq(table.organisationId, scope.organisationId),
    inArray(table.id, scope.ids),
    project && scope.visible ? inArray(project, scope.visible) : undefined,
    project && projectId ? eq(project, projectId) : undefined,
  );
}

export function ownerJoin(views: ViewTable, users: PeopleTable, organisationId: string) {
  return and(eq(users.organisationId, organisationId), eq(users.id, views.ownerId));
}

/** The adapter supplies the project constraint for its native JSON expression. */
export function entriesWhere(
  views: ViewTable,
  member: Pick<Member, "organisationId" | "id">,
  id: string | undefined,
  definitionScope: SQL | undefined,
) {
  return and(
    eq(views.organisationId, member.organisationId),
    or(eq(views.ownerId, member.id), eq(views.visibility, "shared")),
    id ? eq(views.id, id) : undefined,
    definitionScope,
  );
}
