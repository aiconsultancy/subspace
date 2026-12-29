import { and, eq, ne, sql, type SQL } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";

type LabelTables = Pick<typeof postgres | typeof sqlite, "labels" | "projects">;

/** Share the label predicates; the native store passes ids already in its canonical form. */
export function labelQueries<T extends LabelTables>(tables: T) {
  const { labels, projects } = tables;
  return {
    scope: (organisationId: string, id: string) =>
      and(eq(labels.organisationId, organisationId), eq(labels.id, id)),
    list: (organisationId: string, state: "active" | "archived" | undefined, matches?: SQL) =>
      and(
        eq(labels.organisationId, organisationId),
        state ? eq(labels.state, state) : undefined,
        matches,
      ),
    nameTaken: (organisationId: string, id: string, name: string) =>
      sql`select 1 from ${labels} where ${and(
        eq(labels.organisationId, organisationId),
        eq(labels.name, name),
        ne(labels.id, id),
      )} limit 1`,
    hasFrontendPolicy: (organisationId: string) =>
      sql`select 1 from ${projects} where ${and(
        eq(projects.organisationId, organisationId),
        eq(projects.requireFrontendDesignApproval, true),
      )} limit 1`,
  };
}
