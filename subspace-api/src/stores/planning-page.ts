import { Effect, Schema } from "effect";
import { cursorAfter, cursorAnchor } from "../paging";
import { problem } from "../problems";
import { DateOnly, isUuid } from "../validation";

/** Validate both parts of a planning cursor before binding them to a date, integer or UUID. */
export function planningAnchor(
  scope: object,
  cursor: string | undefined,
  order: "date" | "nullableDate" | "number",
) {
  return Effect.gen(function* () {
    const key = yield* cursorAnchor(scope, cursor);
    if (key === undefined) return;
    const [value, id, ...extra] = key.split(":");
    if (value && id && isUuid(id) && extra.length === 0) {
      if (order === "number") {
        if (/^\d{10}$/u.test(value) && Number(value) <= 2147483647)
          return { value: Number(value), id };
      } else if (Schema.is(DateOnly)(value)) return { value, id };
      else if (order === "nullableDate" && value === "none") return { value: null, id };
    }
    return yield* Effect.fail(problem(400, "The cursor is invalid for these filters."));
  });
}

export type PlanningAnchor = { value: string | number | null; id: string };

export function planningPage<T extends { id: string }>(
  rows: readonly T[],
  limit: number,
  scope: object,
  key: (row: T) => string | number | null,
) {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  if (!last || rows.length <= limit) return { items, nextCursor: null };
  const raw = key(last);
  const value = typeof raw === "number" ? String(raw).padStart(10, "0") : (raw ?? "none");
  return { items, nextCursor: cursorAfter(scope, value + ":" + last.id) };
}
