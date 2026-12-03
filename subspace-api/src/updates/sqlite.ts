import { Effect, PubSub, Stream } from "effect";
import type { IssueActivityPublisher } from "../stores/issue-activity/sqlite";
import { IssueChangeSource } from "../updates";

/**
 * One process-local change pair for SQLite. The publisher runs after each commit and never waits
 * for a subscriber; the update hub drains each subscription synchronously and applies its own
 * per-connection limits. A subscription is removed when the scope that opened it closes.
 */
export const sqliteIssueChanges = Effect.fnUntraced(function* () {
  const changes = yield* Effect.acquireRelease(PubSub.unbounded<string>(), PubSub.shutdown);
  const publish: IssueActivityPublisher = (payload) =>
    PubSub.publish(changes, payload).pipe(Effect.asVoid);
  return {
    source: IssueChangeSource.of({
      open: () => PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
    }),
    publish,
  };
});
