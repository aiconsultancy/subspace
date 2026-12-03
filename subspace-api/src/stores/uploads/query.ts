import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";
import type { UploadIdentity } from "../chat-uploads/contract";

type UploadTable = typeof postgres.uploads | typeof sqlite.uploads;
type Scope = UploadIdentity & {
  readonly kind?: (typeof postgres.uploads.$inferSelect)["kind"];
  readonly issueId?: string | null;
};

export const uploadRowFilter = (table: UploadTable, { organisationId, id, kind, issueId }: Scope) =>
  and(
    eq(table.organisationId, organisationId),
    eq(table.id, id.toLowerCase()),
    kind === undefined ? undefined : eq(table.kind, kind),
    issueId ? eq(table.issueId, issueId) : undefined,
  );

export const uploadPurgeEligible = (table: UploadTable, expiration: Date, pendingCutoff: Date) =>
  and(
    isNull(table.purgedAt),
    or(
      eq(table.state, "deleted"),
      lt(table.expiresAt, expiration),
      and(eq(table.state, "pending"), lt(table.createdAt, pendingCutoff)),
    ),
  );

/** Recheck eligibility in the atomic claim. The caller only needs to know if a row was returned. */
export const claimUploadStatement = (
  table: UploadTable,
  row: UploadIdentity,
  expiration: Date,
  pendingCutoff: Date,
) => sql`
  update ${table} set ${sql.identifier(table.state.name)} = ${sql.param("deleted", table.state)}
  where ${and(uploadRowFilter(table, row), uploadPurgeEligible(table, expiration, pendingCutoff))}
  returning 1
`;
