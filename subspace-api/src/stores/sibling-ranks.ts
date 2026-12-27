import { sql, type SQL } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import { rankStep } from "../issue-order";
import { problem } from "../problems";
import type { SiblingPosition } from "../validation";

export type Place = { end: "first" | "last" } | { side: "before" | "after"; anchor: string };

/** Where a request's position puts an item. The anchor is the neighbour as the request names it. */
export function siblingPlace(position: SiblingPosition): Place {
  if (position.at !== undefined) return { end: position.at };
  return position.before !== undefined
    ? { side: "before", anchor: position.before }
    : { side: "after", anchor: position.after };
}

type SiblingList = {
  readonly table: SQL;
  readonly id: SQL;
  readonly column: SQL;
  readonly where: SQL;
  readonly missingAnchor: ReturnType<typeof problem<400>>;
};

/** Allocate a spaced rank while the caller holds its write lock. */
export function allocateRankIn(
  run: (query: SQL) => Effect.Effect<readonly { rank: string | number }[], EffectDrizzleQueryError>,
  { table, id, column, where, missingAnchor }: SiblingList,
  place: Place = { end: "last" },
  movingId?: string,
) {
  return Effect.gen(function* () {
    const others = movingId ? sql`${where} and ${id} <> ${movingId}` : where;
    for (let attempt = 0; attempt < 2; attempt++) {
      const first = "end" in place ? place.end === "first" : place.side === "after";
      let anchor: number | undefined;
      if ("anchor" in place) {
        const [row] = yield* run(sql`select ${column} as rank from ${table}
            where ${others} and ${id} = ${place.anchor.toLowerCase()}`);
        if (!row) return yield* Effect.fail(missingAnchor);
        anchor = Number(row.rank);
      }
      const bound =
        anchor === undefined
          ? sql``
          : first
            ? sql`and ${column} > ${anchor}`
            : sql`and ${column} < ${anchor}`;
      const [row] = yield* run(sql`select ${column} as rank from ${table}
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
          select ${id} as id, row_number() over (order by ${column}, ${id}) * ${rankStep} as rank
          from ${table} where ${where}
        ) update ${table} set ${column} = positions.rank from positions
          where ${table}.${id} = positions.id and ${where}`);
    }
    return yield* Effect.fail(
      problem(
        409,
        "This list has reached its position limit. Retrying the move will not make space.",
      ),
    );
  });
}
