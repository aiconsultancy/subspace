import { sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";

/**
 * Tells an organisation's open update streams to read their access again once the caller's
 * PostgreSQL transaction commits. SQLite's counterpart is `publishAccessChanged`, in
 * stores/issue-activity/sqlite.ts.
 */
export const publishAccessChangedPostgres = (
  db: Pick<EffectPgDatabase, "execute">,
  organisationId: string,
) =>
  db
    .execute(
      sql`select pg_notify('subspace_issues', ${JSON.stringify({ organisationId, accessChanged: true })})`,
    )
    .pipe(Effect.asVoid);
