import { eq, sql } from "drizzle-orm";
import type * as postgres from "../../schema";
import type * as sqlite from "../../db/sqlite-schema";

/** Exact creator-and-key replay lookup on the caller's native issue table. */
export function issueCreationQuery(
  issues: typeof postgres.issues | typeof sqlite.issues,
  organisationId: string,
  createdById: string,
  idempotencyKey: string,
) {
  return sql`
    select ${issues.id} as "id", ${issues.projectId} as "projectId"
    from ${issues}
    where ${eq(issues.organisationId, organisationId)}
      and ${eq(issues.createdById, createdById)}
      and ${eq(issues.idempotencyKey, idempotencyKey)}
  `;
}
