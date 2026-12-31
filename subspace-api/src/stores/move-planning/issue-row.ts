import { sql } from "drizzle-orm";
import { maximumMoveIssues, type MoveIssueRow } from "./contract";

type IssueRecord = Omit<MoveIssueRow, "archived"> & { readonly archivedAt: Date | null };

export function issueColumns<T extends { [K in keyof IssueRecord]: unknown }>(
  table: T,
): Pick<T, keyof IssueRecord> {
  return {
    id: table.id,
    projectId: table.projectId,
    identifier: table.identifier,
    version: table.version,
    type: table.type,
    stateId: table.stateId,
    cycleId: table.cycleId,
    milestoneId: table.milestoneId,
    estimate: table.estimate,
    parentId: table.parentId,
    readyForAgents: table.readyForAgents,
    archivedAt: table.archivedAt,
  };
}

export const issueRow = (row: IssueRecord): MoveIssueRow => ({
  id: row.id,
  projectId: row.projectId,
  identifier: row.identifier,
  version: row.version,
  type: row.type,
  stateId: row.stateId,
  cycleId: row.cycleId,
  milestoneId: row.milestoneId,
  estimate: row.estimate,
  parentId: row.parentId,
  readyForAgents: row.readyForAgents,
  archived: row.archivedAt !== null,
});

// Follow parent links across projects and through archived issues so the planner can validate
// the whole move. UNION also terminates if old data has a cycle.
export const subtreeIds = (
  organisationId: string,
  rootId: string,
  joinChildren = sql`join issues child`,
) => sql`(
  with recursive subtree(id) as (
    select id from issues where organisation_id = ${organisationId} and id = ${rootId}
    union
    select child.id from subtree
    ${joinChildren}
      on child.organisation_id = ${organisationId} and child.parent_id = subtree.id
  )
  select id from subtree limit ${maximumMoveIssues + 1}
)`;
