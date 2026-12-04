import { and, eq, sql, type SQL } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";
import { projectIdScope } from "../project-lookup/query";

export function projectVersionCas(
  table: typeof postgres.projects | typeof sqlite.projects,
  clock: SQL,
): (organisationId: string, projectId: string, expected: number, next: number) => SQL {
  return (organisationId, projectId, expected, next) => sql`update ${table}
    set ${sql.identifier(table.version.name)} = ${sql.param(next, table.version)},
        ${sql.identifier(table.updatedAt.name)} = ${clock}
    where ${and(projectIdScope(table, organisationId, projectId), eq(table.version, expected))}
    returning ${sql.identifier(table.version.name)}`;
}
