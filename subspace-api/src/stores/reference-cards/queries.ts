import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";

/**
 * One statement for each kind of card, whatever the number of references. A record outside the
 * reader's projects gives no row, exactly as one that does not exist. Null projects are no limit.
 */
export function referenceCardQueries(
  schema: typeof postgres | typeof sqlite,
  organisationId: string,
  projects: SQL | null,
) {
  const { issues, uploads } = schema;
  const visible = (projectId: SQL) =>
    projects ? sql`and ${projectId} in ${projects}` : sql.empty();
  return {
    readableIssues: (ids: readonly string[]) => sql`
      select issue.id as id from ${issues} as issue
      where issue.organisation_id = ${organisationId} and issue.id in ${ids}
        ${visible(sql`issue.project_id`)}
    `,
    uploads: (ids: readonly string[]) =>
      and(
        eq(uploads.organisationId, organisationId),
        inArray(uploads.clientId, ids),
        eq(uploads.kind, "chat"),
      ),
  };
}
