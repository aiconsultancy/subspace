import { Effect, Option, Schema } from "effect";
import type { Member } from "../../identity";
import { cursorAfter, cursorAnchor, encodeCursor, readCursor } from "../../paging";
import { problem } from "../../problems";
import { isUuid } from "../../validation";
import type { ProjectEvidence, ProjectEvidenceQuery } from "../../project-evidence-model";
import { readProjectWith } from "../project-access/policy";
import type { IssueEvidenceReadStore } from "./contract";
import { issueEvidenceDtos, mayWriteEvidenceInProject } from "./policy";
import {
  type ProjectEvidenceFilters,
  type ProjectEvidencePosition,
  unassignedGroupPosition,
} from "./project-query";

type Result = typeof ProjectEvidence.Type;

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
    const { summary, groups, items, hasMore } = yield* store.projectPage(
      organisationId,
      project.id,
      policy,
      filters,
      limit,
      after,
    );
    const last = items.at(-1);
    const evidenceRows = items.flatMap((item) => item.evidence);
    const writable =
      evidenceRows.length > 0 && (yield* mayWriteEvidenceInProject(store, member, project));
    const evidence = yield* issueEvidenceDtos(store, member, evidenceRows, writable);
    const byIssue = Map.groupBy(evidence, (entry) => entry.issueId);
    return {
      summary,
      groups,
      items: items.map(({ position: _position, ...item }) => ({
        ...item,
        evidence: byIssue.get(item.id) ?? [],
      })),
      nextCursor:
        hasMore && last
          ? cursorAfter(
              scope,
              JSON.stringify([...last.position.group, encodeCursor(last.position.time, last.id)]),
            )
          : null,
    } satisfies Result;
  });
}
