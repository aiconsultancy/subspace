import { and, eq, sql } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";
import { isUuid } from "../../validation";

type Tables = Pick<typeof postgres | typeof sqlite, "issues" | "issueAliases">;

/**
 * Matches the issue that a UUID or a key names. A key that an issue had before it moved still names
 * that issue, even when another issue holds the key now.
 */
export function issueByReference(
  { issues, issueAliases }: Tables,
  organisationId: string,
  reference: string,
) {
  const inOrganisation = eq(issues.organisationId, organisationId);
  if (isUuid(reference)) return and(inOrganisation, eq(issues.id, reference.toLowerCase()));
  const identifier = reference.toUpperCase();
  return and(
    inOrganisation,
    sql`${issues.id} = coalesce(
      (select ${issueAliases.issueId} from ${issueAliases} where ${and(
        eq(issueAliases.organisationId, organisationId),
        eq(issueAliases.identifier, identifier),
      )}),
      (select ${issues.id} from ${issues} where ${and(
        inOrganisation,
        eq(issues.identifier, identifier),
      )}))`,
  );
}
