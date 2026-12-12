import { Effect, Option, Schema } from "effect";
import type { Member } from "../../identity";
import {
  cursorAfter,
  cursorAnchor,
  encodeCursor,
  isoFromCursorTime,
  readCursor,
} from "../../paging";
import { problem } from "../../problems";
import { isUuid } from "../../validation";
import type { ProjectEvidence, ProjectEvidenceQuery } from "../../project-evidence-model";
import { readProjectWith } from "../project-access/policy";
import type { IssueEvidenceReadStore } from "./contract";
import { issueEvidenceDtos, mayWriteEvidenceInProject } from "./policy";
import {
  type ProjectEvidenceFilters,
  type ProjectEvidencePosition,
  type ProjectEvidenceRow,
  unassignedGroupPosition,
} from "./project-query";

type Result = typeof ProjectEvidence.Type;
type Group = Result["groups"][number];
type Item = Result["items"][number];
type ItemRow = ProjectEvidenceRow & { id: string; groupKey: string };

const decodePosition = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Tuple([
      Schema.Int.check(Schema.isBetween({ minimum: -2147483648, maximum: 2147483647 })),
      Schema.String,
      Schema.String,
      Schema.String,
    ]),
  ),
);
const decodePreviewIds = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);
const invalidPosition = () => problem(400, "The cursor position is invalid.");

function validGroupPosition(
  groupBy: ProjectEvidenceFilters["groupBy"],
  [position, label, key]: ProjectEvidencePosition["group"],
) {
  if (groupBy === "none") return key === "all" && position === 0 && label === "";
  if (key === "none") return position === unassignedGroupPosition && label === "";
  if (!isUuid(key)) return false;
  if (groupBy === "milestone") return label === "";
  // A tracker identifier ends in the same issue number used as its group position.
  const match = /^[A-Z][A-Z0-9]{1,9}-([1-9][0-9]*)$/u.exec(label);
  return match?.[1] === String(position);
}

const readPosition = (scope: { groupBy: ProjectEvidenceFilters["groupBy"] }, cursor?: string) =>
  Effect.gen(function* () {
    const anchor = yield* cursorAnchor(scope, cursor);
    if (anchor === undefined) return undefined;
    const parsed = decodePosition(anchor);
    if (Option.isNone(parsed)) return yield* Effect.fail(invalidPosition());
    const [position, label, key, timeAndId] = parsed.value;
    const group: ProjectEvidencePosition["group"] = [position, label, key];
    if (!validGroupPosition(scope.groupBy, group)) return yield* Effect.fail(invalidPosition());
    const entry = yield* readCursor(timeAndId);
    if (!entry) return yield* Effect.fail(invalidPosition());
    return { group, entry } satisfies ProjectEvidencePosition;
  });

const groupDto = (
  row: ProjectEvidenceRow,
  key: string,
  groupBy: NonNullable<typeof ProjectEvidenceQuery.Type.groupBy>,
): Group => ({
  key,
  tracker:
    groupBy === "tracker" && row.groupTitle !== null
      ? { id: key, identifier: row.groupLabel, title: row.groupTitle }
      : null,
  milestone:
    groupBy === "milestone" && row.groupTitle !== null ? { id: key, name: row.groupTitle } : null,
  issuesWithEvidence: row.groupIssuesWithEvidence,
  issuesTotal: row.groupIssuesTotal,
});

const itemDto = (row: ItemRow, evidence: Item["evidence"]): Item => ({
  id: row.id,
  identifier: row.identifier,
  title: row.title,
  type: row.type,
  state: { id: row.stateId, name: row.stateName, type: row.stateType },
  parent: row.parentId
    ? { id: row.parentId, identifier: row.parentIdentifier, title: row.parentTitle }
    : null,
  milestone: row.milestoneId ? { id: row.milestoneId, name: row.milestoneName } : null,
  groupKey: row.groupKey,
  evidenceCount: row.evidenceCount,
  latestEvidenceAt: isoFromCursorTime(row.latest),
  evidence,
});

export function readProjectEvidence(
  store: IssueEvidenceReadStore,
  member: Member,
  reference: string,
  query: typeof ProjectEvidenceQuery.Type,
) {
  return Effect.gen(function* () {
    const { organisationId } = member;
    const { project, policy } = yield* readProjectWith(store, member, reference);
    const { groupBy = "tracker", state = "all", addedBy = "anyone", limit = 50, cursor } = query;
    const filters = { groupBy, state, addedBy, q: query.q?.trim() ?? "" };
    const scope = {
      org: organisationId,
      actor: member.id,
      projectEvidence: project.id,
      ...filters,
      // Earlier filtered cursors could use timestamps from entries outside the filter.
      ...(addedBy !== "anyone" || filters.q ? { matchingEntryOrder: 2 } : {}),
    };
    const after = yield* readPosition(scope, cursor);
    const rows = yield* store.projectPage(
      organisationId,
      project.id,
      policy,
      filters,
      limit,
      after,
    );
    // The summary rows always yield one row, even for a project without issues.
    const { issuesWithEvidence, entries, completedWithoutEvidence } = rows[0]!;
    const groups = new Map<string, Group>();
    const pageRows: ItemRow[] = [];
    for (const row of rows) {
      if (row.groupKey === null) continue;
      if (!groups.has(row.groupKey)) groups.set(row.groupKey, groupDto(row, row.groupKey, groupBy));
      if (row.id !== null) pageRows.push({ ...row, id: row.id, groupKey: row.groupKey });
    }

    const last = pageRows.at(-1);
    const previewIds = pageRows.flatMap((row) => decodePreviewIds(row.previewIds));
    const evidenceRows = previewIds.length
      ? yield* store.entriesByIds(organisationId, previewIds)
      : [];
    const writable =
      evidenceRows.length > 0 && (yield* mayWriteEvidenceInProject(store, member, project));
    const evidence = yield* issueEvidenceDtos(store, member, evidenceRows, writable);
    const byIssue = Map.groupBy(evidence, (entry) => entry.issueId);
    return {
      summary: { issuesWithEvidence, entries, completedWithoutEvidence },
      groups: [...groups.values()],
      items: pageRows.map((row) => itemDto(row, byIssue.get(row.id) ?? [])),
      nextCursor: last?.hasMore
        ? cursorAfter(
            scope,
            JSON.stringify([
              last.groupPosition,
              last.groupLabel,
              last.groupKey,
              encodeCursor(last.latest, last.id),
            ]),
          )
        : null,
    } satisfies Result;
  });
}
