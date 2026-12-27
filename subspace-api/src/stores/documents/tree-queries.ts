import { sql, type SQL } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import { documentFieldProblem } from "../../core-documents/fields";
import { allocateRankIn } from "../sibling-ranks";
import type { ProjectDocumentEdits, SubtreePage } from "./contract";

const table = sql`project_documents`;

/** The titles from the top of the tree down to this page. */
export const documentPath = (org: string, id: string) => sql`
  with recursive path(id, parent_id, revision_number, distance) as (
    select id, parent_id, revision_number, 0 from ${table} where organisation_id = ${org} and id = ${id}
    union all
    select parent.id, parent.parent_id, parent.revision_number, path.distance + 1
    from path join ${table} as parent on parent.organisation_id = ${org} and parent.id = path.parent_id
  )
  select path.id, revision.title from path
  join project_document_revisions as revision on revision.organisation_id = ${org}
    and revision.document_id = path.id and revision.number = path.revision_number
  order by path.distance desc`;

const subtree = (org: string, id: string) => sql`
  with recursive tree(id, version, revision_number, archived_at, level) as (
    select id, version, revision_number, archived_at, 1 from ${table}
    where organisation_id = ${org} and id = ${id}
    union all
    select child.id, child.version, child.revision_number, child.archived_at, tree.level + 1
    from tree join ${table} as child on child.organisation_id = ${org} and child.parent_id = tree.id
  )
  select id, version, revision_number as "revisionNumber", archived_at is null as active, level
  from tree order by level`;

/** The statements that both engines run as they are, on the transaction that holds the write lock. */
export const treeEdits = (
  org: string,
  run: <A extends Record<string, unknown>>(
    statement: SQL,
  ) => Effect.Effect<A[], EffectDrizzleQueryError>,
): Pick<ProjectDocumentEdits, "subtree" | "allocateRank"> => ({
  subtree: (id) =>
    Effect.map(run<SubtreePage>(subtree(org, id)), (pages) =>
      pages.map((page) => ({ ...page, active: Boolean(page.active) })),
    ),
  allocateRank: (home, parentId, place, movingId) => {
    const homeColumn = home.kind === "project" ? sql`home_project_id` : sql`home_initiative_id`;
    const parent = parentId === null ? sql`parent_id is null` : sql`parent_id = ${parentId}`;
    return allocateRankIn(
      run,
      {
        table,
        id: sql`id`,
        column: sql`rank`,
        where: sql`organisation_id = ${org} and ${homeColumn} = ${home.id} and ${parent}`,
        missingAnchor: documentFieldProblem(
          "position",
          "Choose another document in this sibling list.",
        ),
      },
      place,
      movingId,
    );
  },
});
