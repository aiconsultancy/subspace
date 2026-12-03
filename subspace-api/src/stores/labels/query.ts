import { and, eq, ne } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";

type LabelTables = Pick<typeof postgres | typeof sqlite, "labels" | "projects">;

/** Share the label predicates; the native store passes ids already in its canonical form. */
export function labelQueries<T extends LabelTables>(tables: T) {
  const { labels, projects } = tables;
  return {
    scope: (organisationId: string, id: string) =>
      and(eq(labels.organisationId, organisationId), eq(labels.id, id)),
    list: (organisationId: string, includeArchived: boolean) =>
      and(
        eq(labels.organisationId, organisationId),
        includeArchived ? undefined : eq(labels.state, "active"),
      ),
    nameTaken: (organisationId: string, id: string, name: string) =>
      and(eq(labels.organisationId, organisationId), eq(labels.name, name), ne(labels.id, id)),
    requiresFrontendApproval: (organisationId: string) =>
      and(
        eq(projects.organisationId, organisationId),
        eq(projects.requireFrontendDesignApproval, true),
      ),
  };
}
