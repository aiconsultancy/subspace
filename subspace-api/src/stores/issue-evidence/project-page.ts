import { Schema } from "effect";
import { createHash } from "node:crypto";
import { cursorTimeFromDate, isoFromCursorTime } from "../../paging";
import type { ProjectEvidencePage } from "./contract";
import type { ProjectEvidenceFilters } from "./project-query";

type Group = ProjectEvidencePage["groups"][number];
type Item = ProjectEvidencePage["items"][number];
type GroupColumns = {
  groupKey: string;
  groupPosition: number;
  groupLabel: string;
  groupTitle: string | null;
};
type NullColumns<T> = { [K in keyof T]: null };
type ParentColumns = { parentId: string; parentIdentifier: string; parentTitle: string };
type MilestoneColumns = { milestoneId: string; milestoneName: string };
type ItemColumns<Time> = {
  id: Item["id"];
  identifier: Item["identifier"];
  title: Item["title"];
  type: Item["type"];
  stateId: Item["state"]["id"];
  stateName: Item["state"]["name"];
  stateType: Item["state"]["type"];
  evidenceCount: number;
  latest: Time;
} & (ParentColumns | NullColumns<ParentColumns>) &
  (MilestoneColumns | NullColumns<MilestoneColumns>);

/** The left joins can yield a summary alone, a group alone, or a group with an item. */
export type ProjectEvidenceRow<Time extends number | string = string> =
  ProjectEvidencePage["summary"] & {
    groupIssuesWithEvidence: number;
    groupIssuesTotal: number;
    previewIds: string;
    revisionDigest: string | null;
    revisionKeys: string | null;
  } & (
      | (GroupColumns & ItemColumns<Time>)
      | ((GroupColumns | NullColumns<GroupColumns>) & NullColumns<ItemColumns<Time>>)
    );

const decodePreviewIds = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

// PostgreSQL returns a cursor time directly. SQLite returns epoch milliseconds.
const toCursorTime = (time: number | string) =>
  typeof time === "number" ? cursorTimeFromDate(new Date(time)) : time;

/** Decode the SQL result and keep preview IDs for items inside the page. */
export function assembleProjectEvidencePage(
  rows: readonly ProjectEvidenceRow<number | string>[],
  groupBy: ProjectEvidenceFilters["groupBy"],
  limit: number,
): ProjectEvidencePage {
  // The summary guarantees one row. The query puts the ordered keys on that first row only.
  const { issuesWithEvidence, entries, completedWithoutEvidence, revisionDigest, revisionKeys } =
    rows[0]!;
  const revision = revisionDigest ?? createHash("sha256").update(revisionKeys!).digest("hex");
  const groups = new Map<string, Group>();
  for (const row of rows) {
    const { groupKey: key, groupLabel, groupTitle } = row;
    if (key === null || groups.has(key)) continue;
    groups.set(key, {
      key,
      tracker:
        groupBy === "tracker" && groupTitle !== null
          ? { id: key, identifier: groupLabel, title: groupTitle }
          : null,
      milestone:
        groupBy === "milestone" && groupTitle !== null ? { id: key, name: groupTitle } : null,
      issuesWithEvidence: row.groupIssuesWithEvidence,
      issuesTotal: row.groupIssuesTotal,
    });
  }
  if (groupBy === "none" && groups.size === 0)
    groups.set("all", {
      key: "all",
      tracker: null,
      milestone: null,
      issuesWithEvidence: 0,
      issuesTotal: 0,
    });

  const candidates = rows.filter((row) => row.id !== null);
  const selected = candidates.slice(0, limit);
  const last = selected.at(-1);
  const nextAnchor =
    candidates.length > limit && last
      ? {
          group: [last.groupPosition, last.groupLabel, last.groupKey] as const,
          time: toCursorTime(last.latest),
          id: last.id,
        }
      : null;
  return {
    summary: { issuesWithEvidence, entries, completedWithoutEvidence },
    groups: [...groups.values()],
    previewIds: selected.flatMap((row) => decodePreviewIds(row.previewIds)),
    nextAnchor,
    revision,
    items: selected.map((row): Item => ({
      id: row.id,
      identifier: row.identifier,
      title: row.title,
      type: row.type,
      state: { id: row.stateId, name: row.stateName, type: row.stateType },
      parent:
        row.parentId === null
          ? null
          : { id: row.parentId, identifier: row.parentIdentifier, title: row.parentTitle },
      milestone: row.milestoneId === null ? null : { id: row.milestoneId, name: row.milestoneName },
      groupKey: row.groupKey,
      evidenceCount: row.evidenceCount,
      latestEvidenceAt: isoFromCursorTime(toCursorTime(row.latest)),
    })),
  };
}
