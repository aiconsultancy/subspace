import { sql } from "drizzle-orm";
import { issues } from "../../schema";

/** Checks the ancestry of a scoped issue, for candidate listing and writes. */
export function invalidParentPostgres(
  org: string,
  candidate: string | typeof issues.id,
  movingId?: string,
) {
  return sql`exists (
    with recursive ancestry(id, parent_id, archived_at) as (
      select node.id, node.parent_id, node.archived_at from ${issues} node
      where node.organisation_id = ${org} and node.id = ${candidate}
      union all
      select node.id, node.parent_id, node.archived_at from ${issues} node
      join ancestry on node.id = ancestry.parent_id
      where node.organisation_id = ${org}
    ) cycle id set cyclic using traversal
    select 1 from ancestry
    where cyclic or archived_at is not null or id = ${movingId ?? null}::uuid
  )`;
}
