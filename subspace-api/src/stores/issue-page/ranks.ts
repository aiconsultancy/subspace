import { sql, type SQL } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import type { Member } from "../../identity";
import type { IssuePosition } from "../../issue-contract";
import { allocateRankIn, siblingPlace, type Place } from "../sibling-ranks";
import { problem } from "../../problems";
import type { IssueCreateStore } from "../issue-create/contract";
import type { ProjectReads } from "../project-access/contract";
import { readIssueProjectForWriteWith, readIssueProjectWith } from "../project-access/policy";

export type AllocateRank = (
  scope: { projectId: string } | { parentId: string },
  place?: Place,
  movingId?: string,
) => Effect.Effect<number, EffectDrizzleQueryError | ReturnType<typeof problem<400 | 409>>>;

export function allocateRankWith(
  org: string,
  run: (query: SQL) => Effect.Effect<readonly { rank: string | number }[], EffectDrizzleQueryError>,
): AllocateRank {
  return (scope, place, movingId) => {
    const child = "parentId" in scope;
    const column = child ? sql`sub_issue_rank` : sql`project_rank`;
    const group = child ? sql`parent_id = ${scope.parentId}` : sql`project_id = ${scope.projectId}`;
    return allocateRankIn(
      run,
      {
        table: sql`issues`,
        id: sql`id`,
        column,
        where: sql`organisation_id = ${org} and ${group}`,
        missingAnchor: problem(400, "Choose another issue in this list."),
      },
      place,
      movingId,
    );
  };
}

type PlacementStore = ProjectReads &
  Pick<IssueCreateStore, "issue" | "allocateRank" | "blockedParent">;
type Placement = {
  projectId: string;
  parentId?: string | null;
  projectPosition?: typeof IssuePosition.Type;
  subIssuePosition?: typeof IssuePosition.Type;
  moving?: { id: string; parentId: string | null };
};

function resolvePosition(
  store: PlacementStore,
  member: Member,
  projectId: string,
  position?: typeof IssuePosition.Type,
) {
  return Effect.gen(function* () {
    if (!position) return;
    const place = siblingPlace(position);
    if ("end" in place) return place;
    const anchor = yield* store.issue(place.anchor);
    if (!anchor) return yield* Effect.fail(problem(404, "Issue not found."));
    if (anchor.projectId !== projectId)
      yield* readIssueProjectWith(store, member, anchor.projectId);
    return { ...place, anchor: anchor.id };
  });
}

/** The issue's project is already authorised. A new parent or a sibling move
 * also needs write access to the parent, which can belong to another project. */
export function issuePlacement(store: PlacementStore, member: Member, input: Placement) {
  return Effect.gen(function* () {
    const { projectId, parentId, projectPosition, subIssuePosition, moving } = input;
    let parent = parentId === undefined ? moving?.parentId : parentId;
    if (subIssuePosition && !parent)
      return yield* Effect.fail(problem(400, "Only a child issue has a sibling position."));
    if (parent && (parentId !== undefined || subIssuePosition)) {
      const row = yield* store.issue(parent);
      if (!row) return yield* Effect.fail(problem(404, "Issue not found."));
      if (row.projectId !== projectId) yield* readIssueProjectForWriteWith(store, member, row);
      if (yield* store.blockedParent(row.id, moving?.id)) {
        const detail = "The parent is archived or would create a cycle.";
        return yield* Effect.fail({ ...problem(409, detail), errors: { parentId: [detail] } });
      }
      parent = row.id;
    }

    const projectRank =
      !moving || projectPosition
        ? yield* store.allocateRank(
            { projectId },
            yield* resolvePosition(store, member, projectId, projectPosition),
            moving?.id,
          )
        : undefined;
    let subIssueRank: number | null | undefined;
    if (parent !== moving?.parentId || subIssuePosition) {
      subIssueRank = parent
        ? yield* store.allocateRank(
            { parentId: parent },
            yield* resolvePosition(store, member, projectId, subIssuePosition),
            moving?.id,
          )
        : null;
    }
    return { parentId: parentId === undefined ? undefined : parent, projectRank, subIssueRank };
  });
}
