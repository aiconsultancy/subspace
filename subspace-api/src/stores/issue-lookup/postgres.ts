import { and, type SQL } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { issueAliases, issues } from "../../schema";
import { issueByReference } from "./query";

export function lookupIssuePostgres(
  db: Pick<EffectPgDatabase, "select">,
  organisationId: string,
  reference: string,
  visible?: SQL,
) {
  return db
    .select()
    .from(issues)
    .where(and(issueByReference({ issues, issueAliases }, organisationId, reference), visible))
    .pipe(Effect.map(([row]) => row));
}
