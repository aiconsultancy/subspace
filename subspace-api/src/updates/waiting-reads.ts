import { Effect } from "effect";

/** Share a snapshot only among callers who asked before it started. */
export function shareWaitingReads<Event extends object, A, E, R>() {
  const waiting = new WeakMap<Event, Map<string, Effect.Effect<A, E, R>>>();

  return (event: Event, authority: string, snapshot: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      let reads = waiting.get(event);
      if (!reads) {
        reads = new Map();
        waiting.set(event, reads);
      }
      const pending = reads.get(authority);
      if (pending) return yield* pending;

      // Effect.cached runs in its own fibre while any caller is still waiting.
      const read = yield* Effect.cached(
        Effect.yieldNow.pipe(
          Effect.andThen(
            Effect.suspend(() => {
              reads.delete(authority);
              return snapshot;
            }),
          ),
        ),
      );
      const shared = reads.get(authority) ?? read;
      reads.set(authority, shared);
      return yield* shared;
    });
}
