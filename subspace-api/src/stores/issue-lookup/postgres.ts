import type { SQL } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { issueAliases, issues } from "../../schema";
import { issueLookup } from "./query";

export function lookupIssuePostgres(
  db: Pick<EffectPgDatabase, "select">,
  organisationId: string,
  reference: string,
  visible?: SQL,
) {
  return issueLookup(
    issues,
    issueAliases,
    (where) => db.select().from(issues).where(where),
    (where) => db.select({ id: issueAliases.issueId }).from(issueAliases).where(where),
    organisationId,
    reference,
    visible,
  );
}
