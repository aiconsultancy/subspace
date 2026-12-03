import { PgClient } from "@effect/sql-pg";
import { Effect, Layer, Stream } from "effect";
import { IssueChangeSource } from "../updates";

/** Serves issue changes from PostgreSQL's LISTEN queue on `subspace_issues`. */
export function postgresChangeSourceLayer() {
  return Layer.effect(
    IssueChangeSource,
    Effect.gen(function* () {
      const pg = yield* PgClient.PgClient;
      return IssueChangeSource.of({
        open: () =>
          pg
            .listen("subspace_issues")
            .pipe(
              Effect.map((queue) => Stream.map(Stream.fromQueue(queue), ({ payload }) => payload)),
            ),
      });
    }),
  );
}
