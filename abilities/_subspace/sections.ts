import { Effect, type Schema } from "effect";
import { type accountFor, apiPath } from "./client.ts";
import type { Gap, SUBSPACE_ERRORS } from "./schemas.ts";

type Failure = (typeof SUBSPACE_ERRORS)[number]["Type"];
type Evidence = { sources: string[]; gaps: (typeof Gap.Type)[] };
type Section<A> = Evidence & { value: A | null };

export const missing = (gap: typeof Gap.Type): Section<never> => ({
  value: null,
  sources: [],
  gaps: [gap],
});

export const collect = <A>(path: string, read: Effect.Effect<A, Failure>) =>
  read.pipe(
    Effect.match({
      onSuccess: (value): Section<A> => ({ value, sources: [path], gaps: [] }),
      onFailure: (error) =>
        missing({
          path,
          ...(error._tag === "SubspaceRefused"
            ? { reason: error._tag, status: error.status }
            : { reason: error._tag }),
        }),
    }),
  );

export function sections(get: ReturnType<typeof accountFor>["get"]) {
  const section = <A, I>(
    route: string,
    schema: Schema.Codec<A, I>,
    query: Parameters<typeof apiPath>[1] = {},
  ) => collect(apiPath(route, query), get(route, schema, query));
  const page = <A extends { nextCursor: string | null }, I>(
    route: string,
    schema: Schema.Codec<A, I>,
    query: Parameters<typeof apiPath>[1] = {},
  ) =>
    section(route, schema, query).pipe(
      Effect.map((result) => {
        const cursor = result.value?.nextCursor;
        if (!cursor) return result;
        const gap: typeof Gap.Type = {
          path: apiPath(route, { ...query, cursor }),
          reason: "more",
        };
        return { ...result, gaps: [gap] };
      }),
    );

  return { section, page };
}
