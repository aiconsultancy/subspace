import { Effect, type Schema } from "effect";
import { type accountFor, apiPath } from "../_subspace/client.ts";
import { sections } from "../_subspace/sections.ts";
import { type Gap, pageOf } from "../_subspace/schemas.ts";

// Stop after two pages per dataset, even if a server repeats a cursor.
export function bounded(get: ReturnType<typeof accountFor>["get"]) {
  const { section } = sections(get);
  return <A, I>(
    path: string,
    schema: Schema.Codec<A, I>,
    query: Parameters<typeof apiPath>[1],
    key: (item: A) => string,
  ) =>
    Effect.gen(function* () {
      const items = new Map<string, A>();
      const sources: string[] = [];
      const gaps: (typeof Gap.Type)[] = [];
      let cursor: string | undefined;
      const params = () => ({ ...query, limit: "50", cursor });
      for (let i = 0; i < 2; i++) {
        const result = yield* section(path, pageOf(schema), params());
        sources.push(...result.sources);
        gaps.push(...result.gaps);
        if (!result.value) break;
        for (const row of result.value.items) items.set(key(row), row);
        if (!result.value.nextCursor) break;
        cursor = result.value.nextCursor;
        if (i === 1) gaps.push({ path: apiPath(path, params()), reason: "more" });
      }
      return { items: [...items.values()], sources, gaps };
    });
}
