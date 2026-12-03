import { and, eq, sql, type SQL } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";

export function touchIssueStatement(
  issues: typeof postgres.issues | typeof sqlite.issues,
  organisationId: string,
  issueId: string,
  lastActivityAt: SQL,
) {
  return sql`
    update ${issues} set ${sql.identifier(issues.lastActivityAt.name)} = ${lastActivityAt}
    where ${and(eq(issues.organisationId, organisationId), eq(issues.id, issueId))}
  `;
}
