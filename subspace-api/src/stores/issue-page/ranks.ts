import { sql, type SQL } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import type { Member } from "../../identity";
import type { IssuePosition } from "../../issue-contract";
import { rankStep } from "../../issue-order";
import { problem } from "../../problems";
import type { IssueCreateStore } from "../issue-create/contract";
import type { ProjectReads } from "../project-access/contract";
import { readIssueProjectForWriteWith, readIssueProjectWith } from "../project-access/policy";

type Place = { end: "first" | "last" } | { side: "before" | "after"; anchor: string };

export type AllocateRank = (
  scope: { projectId: string } | { parentId: string },
  place?: Place,
  movingId?: string,
) => Effect.Effect<number, EffectDrizzleQueryError | ReturnType<typeof problem<400 | 409>>>;

/** The caller holds the organisation write lock or a SQLite immediate transaction.
 * Read just the two neighbours. Only a full gap needs to renumber the list. */
export function allocateRankWith(
  org: string,
  run: (query: SQL) => Effect.Effect<readonly { rank: string | number }[], EffectDrizzleQueryError>,
): AllocateRank {
  return (scope, place = { end: "last" }, movingId) =>
    Effect.gen(function* () {
      const column = "parentId" in scope ? sql`sub_issue_rank` : sql`project_rank`;
      const group =
        "parentId" in scope
          ? sql`parent_id = ${scope.parentId}`
          : sql`project_id = ${scope.projectId}`;
      const where = sql`organisation_id = ${org} and ${group}`;
      const others = movingId ? sql`${where} and id <> ${movingId}` : where;
      for (let attempt = 0; attempt < 2; attempt++) {
        const first = "end" in place ? place.end === "first" : place.side === "after";
        let anchor: number | undefined;
        if ("anchor" in place) {
          const [row] = yield* run(sql`select ${column} as rank from issues
            where ${others} and id = ${place.anchor}`);
          if (!row) return yield* Effect.fail(problem(400, "Choose another issue in this list."));
          anchor = Number(row.rank);
        }
        const bound =
          anchor === undefined
            ? sql``
            : first
              ? sql`and ${column} > ${anchor}`
              : sql`and ${column} < ${anchor}`;
        const [row] = yield* run(sql`select ${column} as rank from issues
          where ${others} ${bound} order by ${column} ${first ? sql`asc` : sql`desc`} limit 1`);
        const neighbour = row ? Number(row.rank) : undefined;
        const left = first ? anchor : neighbour;
        const right = first ? neighbour : anchor;
        const rank =
          left === undefined
            ? right === undefined
              ? rankStep
              : right - rankStep
            : right === undefined
              ? left + rankStep
              : left + Math.floor((right - left) / 2);
        if (
          Number.isSafeInteger(rank) &&
          (left === undefined || rank > left) &&
          (right === undefined || rank < right)
        )
          return rank;
        if (attempt > 0) break;
        // Re-spacing changes neither issue versions nor timestamps.
        yield* run(sql`with positions as (
          select id, row_number() over (order by ${column}, id) * ${rankStep} as rank
          from issues where ${where}
        ) update issues set ${column} = positions.rank from positions where issues.id = positions.id`);
      }
      return yield* Effect.fail(
        problem(
          409,
          "This list has reached its position limit. Retrying the move will not make space.",
        ),
      );
    });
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
    if (position.at !== undefined) return { end: position.at };
    const side = position.before !== undefined ? "before" : "after";
    const anchor = yield* store.issue(position.before ?? position.after);
    if (!anchor) return yield* Effect.fail(problem(404, "Issue not found."));
    if (anchor.projectId !== projectId)
      yield* readIssueProjectWith(store, member, anchor.projectId);
    return { side, anchor: anchor.id } as const;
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
