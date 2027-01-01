import type { MoveIssueRow } from "./contract";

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
