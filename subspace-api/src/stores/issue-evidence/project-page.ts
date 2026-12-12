import { Effect, Schema } from "effect";
import { cursorTimeFromDate, isoFromCursorTime } from "../../paging";
import type { IssueEvidenceRow, ProjectEvidencePage } from "./contract";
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
  } & (
      | (GroupColumns & ItemColumns<Time>)
      | ((GroupColumns | NullColumns<GroupColumns>) & NullColumns<ItemColumns<Time>>)
    );

const decodePreviewIds = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

/** Decode the SQL result and load previews only for items kept after the lookahead. */
export function assembleProjectEvidencePage<E>(
  rows: readonly ProjectEvidenceRow<number | string>[],
  groupBy: ProjectEvidenceFilters["groupBy"],
  limit: number,
  readEntries: (ids: readonly string[]) => Effect.Effect<readonly IssueEvidenceRow[], E>,
) {
  return Effect.gen(function* () {
    // The aggregate summary guarantees one row, even when there are no project issues.
    const { issuesWithEvidence, entries, completedWithoutEvidence } = rows[0]!;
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
    const ids = selected.flatMap((row) => decodePreviewIds(row.previewIds));
    const evidence = ids.length ? yield* readEntries(ids) : [];
    const byIssue = Map.groupBy(evidence, (entry) => entry.issueId);
    return {
      summary: { issuesWithEvidence, entries, completedWithoutEvidence },
      groups: [...groups.values()],
      hasMore: candidates.length > limit,
      items: selected.map((row): Item => {
        // PostgreSQL returns a cursor time directly. SQLite returns epoch milliseconds.
        const time =
          typeof row.latest === "number" ? cursorTimeFromDate(new Date(row.latest)) : row.latest;
        return {
          id: row.id,
          identifier: row.identifier,
          title: row.title,
          type: row.type,
          state: { id: row.stateId, name: row.stateName, type: row.stateType },
          parent:
            row.parentId === null
              ? null
              : { id: row.parentId, identifier: row.parentIdentifier, title: row.parentTitle },
          milestone:
            row.milestoneId === null ? null : { id: row.milestoneId, name: row.milestoneName },
          groupKey: row.groupKey,
          evidenceCount: row.evidenceCount,
          latestEvidenceAt: isoFromCursorTime(time),
          evidence: byIssue.get(row.id) ?? [],
          position: { group: [row.groupPosition, row.groupLabel, row.groupKey], time },
        };
      }),
    } satisfies ProjectEvidencePage;
  });
}
