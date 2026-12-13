import { Effect, Option, Schema } from "effect";
import type { Member } from "../../identity";
import { cursorAfter, cursorAnchor, encodeCursor, readCursor } from "../../paging";
import { problem, problemTypes, typedProblem } from "../../problems";
import type { ProjectEvidence, ProjectEvidenceQuery } from "../../project-evidence-model";
import { ProjectKey } from "../../projects";
import { isUuid } from "../../validation";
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
      Schema.String.check(
        Schema.isPattern(
          /^(?:[a-f0-9]{64}|(?:0|[1-9][0-9]{0,43})(?:\.(?:0|[1-9][0-9]{0,43})){2})$/u,
        ),
      ),
    ]),
  ),
);
const invalidPosition = () => problem(400, "The cursor position is invalid.");
const isProjectKey = Schema.is(ProjectKey);

function validGroupPosition(
  groupBy: ProjectEvidenceFilters["groupBy"],
  [position, label, key]: ProjectEvidencePosition["group"],
) {
  if (groupBy === "none") return key === "all" && position === 0 && label === "";
  if (key === "none") return position === unassignedGroupPosition && label === "";
  if (!isUuid(key)) return false;
  if (groupBy === "milestone") return label === "";
  // A tracker identifier ends in the same issue number used as its group position.
  const [projectKey, number, extra] = label.split("-");
  return (
    extra === undefined && isProjectKey(projectKey) && position > 0 && number === String(position)
  );
}

const readPosition = (scope: { groupBy: ProjectEvidenceFilters["groupBy"] }, cursor?: string) =>
  Effect.gen(function* () {
    const anchor = yield* cursorAnchor(scope, cursor);
    if (anchor === undefined) return undefined;
    const parsed = decodePosition(anchor);
    if (Option.isNone(parsed)) return yield* Effect.fail(invalidPosition());
    const [position, label, key, timeAndId, revision] = parsed.value;
    const group: ProjectEvidencePosition["group"] = [position, label, key];
    if (!validGroupPosition(scope.groupBy, group)) return yield* Effect.fail(invalidPosition());
    const entry = yield* readCursor(timeAndId);
    if (!entry) return yield* Effect.fail(invalidPosition());
    return { position: { group, entry } satisfies ProjectEvidencePosition, revision };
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
    };
    const after = yield* readPosition(scope, cursor);
    const { summary, groups, items, previewIds, nextAnchor, revision } = yield* store.projectPage(
      organisationId,
      project.id,
      policy,
      filters,
      limit,
      after?.position,
    );
    if (after && after.revision !== revision)
      return yield* Effect.fail(
        typedProblem(
          409,
          problemTypes.staleCursor,
          "The results changed. Load them again from the first page.",
        ),
      );
    const previewEntries =
      previewIds.length > 0 ? yield* store.projectPreviews(organisationId, previewIds) : [];
    const writable =
      previewEntries.length > 0 && (yield* mayWriteEvidenceInProject(store, member, project));
    const evidence = yield* issueEvidenceDtos(store, member, previewEntries, writable);
    const byIssue = Map.groupBy(evidence, (entry) => entry.issueId);
    return {
      summary,
      groups,
      items: items.map((item) => ({
        ...item,
        evidence: byIssue.get(item.id) ?? [],
      })),
      nextCursor: nextAnchor
        ? cursorAfter(
            scope,
            JSON.stringify([
              ...nextAnchor.group,
              encodeCursor(nextAnchor.time, nextAnchor.id),
              revision,
            ]),
          )
        : null,
    } satisfies Result;
  });
}
