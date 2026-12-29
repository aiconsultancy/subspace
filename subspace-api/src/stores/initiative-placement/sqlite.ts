import { and, eq, inArray, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import { initiativeFleets, initiatives } from "../../db/sqlite-schema";
import { maxInitiativeAncestorDepth } from "../../initiative-contract";
import { Uuid } from "../../validation";

const AncestorIds = Schema.fromJsonString(Schema.Array(Uuid));

/** Read placement facts on the transaction that will use them. */
export function initiativePlacementsSqlite(
  db: Pick<SqliteDatabase, "all">,
  organisationId: string,
  selector: { id: string } | { ids: readonly string[] } | { name: string } | { fleetId: string },
) {
  if ("ids" in selector && !selector.ids.length) {
    return Effect.succeed<
      { id: string; archived: boolean; fleetId: string | null; ancestorIds: string[] }[]
    >([]);
  }
  const org = organisationId.toLowerCase();
  const match =
    "id" in selector
      ? eq(initiatives.id, selector.id.toLowerCase())
      : "ids" in selector
        ? inArray(
            initiatives.id,
            selector.ids.map((id) => id.toLowerCase()),
          )
        : "fleetId" in selector
          ? sql`(${initiatives.fleetId} = ${selector.fleetId.toLowerCase()} or exists (
            select 1 from ${initiativeFleets}
            where ${initiativeFleets.organisationId} = ${initiatives.organisationId}
              and ${initiativeFleets.initiativeId} = ${initiatives.id}
              and ${initiativeFleets.fleetId} = ${selector.fleetId.toLowerCase()}
          ))`
          : eq(initiatives.name, selector.name);
  return db
    .all<{ id: string; archived: number; fleetId: string | null; ancestorIds: string }>(sql`
      with recursive lineage(candidate_id, id, parent_id, fleet_id, archived, depth, path) as (
        select id, id, parent_id, fleet_id, archived, 0, '/' || id || '/'
        from ${initiatives}
        where ${and(eq(initiatives.organisationId, org), match)}
        union all
        select child.candidate_id, parent.id, parent.parent_id, parent.fleet_id, parent.archived,
          child.depth + 1, child.path || parent.id || '/'
        from lineage child
        join ${initiatives} parent on parent.id = child.parent_id and parent.organisation_id = ${org}
        where instr(child.path, '/' || parent.id || '/') = 0
      )
      select candidate.candidate_id as id,
        max(case when candidate.depth <= ${maxInitiativeAncestorDepth} then candidate.archived else 0 end) as archived,
        json_group_array(candidate.id order by candidate.depth)
          filter (where candidate.depth <= ${maxInitiativeAncestorDepth}) as "ancestorIds",
        (select ancestor.fleet_id from lineage ancestor
         where ancestor.candidate_id = candidate.candidate_id and ancestor.fleet_id is not null
         order by ancestor.depth limit 1) as "fleetId"
      from lineage candidate group by candidate.candidate_id
    `)
    .pipe(
      Effect.flatMap((rows) =>
        Effect.forEach(rows, ({ ancestorIds, ...row }) =>
          Schema.decodeUnknownEffect(AncestorIds)(ancestorIds).pipe(
            Effect.orDie,
            Effect.map((ids) => ({
              ...row,
              archived: Boolean(row.archived),
              ancestorIds: [...ids],
            })),
          ),
        ),
      ),
    );
}
