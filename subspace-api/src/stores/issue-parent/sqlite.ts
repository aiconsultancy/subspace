import { sql } from "drizzle-orm";
import { issues } from "../../db/sqlite-schema";

/** Checks the ancestry of a scoped issue, for candidate listing and writes. */
export function invalidParentSqlite(
  organisationId: string,
  candidate: string | typeof issues.id,
  movingId?: string,
) {
  const org = organisationId.toLowerCase();
  const id = typeof candidate === "string" ? candidate.toLowerCase() : candidate;
  return sql`exists (
    with recursive ancestry(id, parent_id, archived_at, path, cyclic) as (
      select node.id, node.parent_id, node.archived_at, '/' || node.id || '/', 0
      from ${issues} node
      where node.organisation_id = ${org} and node.id = ${id}
      union all
      select node.id, node.parent_id, node.archived_at, ancestry.path || node.id || '/',
        instr(ancestry.path, '/' || node.id || '/') > 0
      from ${issues} node
      join ancestry on node.id = ancestry.parent_id
      where node.organisation_id = ${org} and not ancestry.cyclic
    )
    select 1 from ancestry
    where cyclic or archived_at is not null or id = ${movingId?.toLowerCase() ?? null}
  )`;
}
