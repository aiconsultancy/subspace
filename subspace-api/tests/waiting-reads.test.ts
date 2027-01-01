import { expect, test } from "bun:test";
import { Deferred, Effect, Fiber } from "effect";
import { shareWaitingReads } from "../src/updates/waiting-reads";

test("shares only waiting reads for the same event and authority", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const read = shareWaitingReads<object, string, never, never>();
      const event = {};
      const started = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const first = yield* Effect.forkChild(
        read(
          event,
          "member",
          Deferred.succeed(started, void 0).pipe(
            Effect.andThen(Deferred.await(finish)),
            Effect.as("shared"),
          ),
        ),
        { startImmediately: true },
      );
      const second = yield* Effect.forkChild(
        read(event, "member", Effect.die("Expected to join the first read.")),
        { startImmediately: true },
      );
      const other = yield* Effect.forkChild(
        read(event, "other member", Effect.succeed("other member")),
        { startImmediately: true },
      );
      const otherEvent = yield* Effect.forkChild(
        read({}, "member", Effect.succeed("other event")),
        { startImmediately: true },
      );
      yield* Deferred.await(started);
      yield* Fiber.interrupt(first);
      expect(yield* read(event, "member", Effect.succeed("late"))).toBe("late");
      expect(yield* Fiber.join(other)).toBe("other member");
      expect(yield* Fiber.join(otherEvent)).toBe("other event");
      yield* Deferred.succeed(finish, void 0);
      expect(yield* Fiber.join(second)).toBe("shared");
    }).pipe(Effect.timeout("2 seconds")),
  ));

test("a later caller retries a failed snapshot", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const read = shareWaitingReads<object, string, string, never>();
      const event = {};
      const failed = yield* Effect.forkChild(
        Effect.flip(read(event, "member", Effect.fail("failed"))),
        { startImmediately: true },
      );
      expect(
        yield* Effect.flip(read(event, "member", Effect.die("Expected to join the failed read."))),
      ).toBe("failed");
      expect(yield* Fiber.join(failed)).toBe("failed");
      expect(yield* read(event, "member", Effect.succeed("retried"))).toBe("retried");
    }).pipe(Effect.timeout("2 seconds")),
  ));

test("a caller who leaves before the snapshot starts holds nobody up", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const read = shareWaitingReads<object, string, never, never>();
      const event = {};
      let snapshots = 0;
      const snapshot = Effect.sync(() => `snapshot ${++snapshots}`);
      const left = yield* Effect.forkChild(read(event, "member", snapshot), {
        startImmediately: true,
      });
      yield* Fiber.interrupt(left);
      expect(snapshots).toBe(0);
      expect(yield* read(event, "member", snapshot)).toBe("snapshot 1");
      expect(yield* read({}, "member", snapshot)).toBe("snapshot 2");
    }).pipe(Effect.timeout("2 seconds")),
  ));
