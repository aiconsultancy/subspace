import { describe, expect, test } from "bun:test";
import { Deferred, Duration, Effect, Exit, Option, Queue, Stream } from "effect";
import type { Done } from "effect/Cause";
import {
  IssueChangeSource,
  UpdateHub,
  updateHubLayer,
  type Subscriber,
  type Notice,
} from "../src/updates";

const organisationA = "00000000-0000-4000-8000-000000000001";
const organisationB = "00000000-0000-4000-8000-000000000002";
const projectA = "00000000-0000-4000-8000-0000000000a1";
const projectB = "00000000-0000-4000-8000-0000000000b1";
const issueId = "00000000-0000-4000-8000-0000000000c1";

type Hub = (typeof UpdateHub)["Service"];

const change = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    organisationId: organisationA,
    projectId: projectA,
    projectKey: "alpha",
    issueId,
    identifier: "ALPHA-1",
    parentIdentifier: null,
    version: 1,
    action: "updated",
    auditId: null,
    actorType: "human",
    occurredAt: "2026-12-02T09:00:00.000Z",
    ...overrides,
  });

const sourceOf = (payloads: Queue.Queue<string, Done>) =>
  IssueChangeSource.of({ open: () => Effect.succeed(Stream.fromQueue(payloads)) });

const accessChanged = (organisationId: string) =>
  JSON.stringify({ organisationId, accessChanged: true });

const newSubscriber = (
  memberId: string,
  organisationId: string,
  projects: readonly string[],
): Effect.Effect<Subscriber> =>
  Effect.map(Queue.dropping<Notice, Done>(8), (queue) => ({
    organisationId,
    memberId,
    projects: new Set(projects),
    accessRevision: 0,
    queue,
  }));

const withHub = <A, E>(
  source: (typeof IssueChangeSource)["Service"],
  body: (hub: Hub) => Effect.Effect<A, E>,
): Effect.Effect<A, E> =>
  Effect.gen(function* () {
    const hub = yield* UpdateHub;
    return yield* body(hub);
  }).pipe(
    Effect.provide(updateHubLayer({ perUser: 2, total: 8 })),
    Effect.provideService(IssueChangeSource, source),
  );

const admit = (hub: Hub, subscriber: Subscriber) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 100; attempt++) {
      const admission = hub.subscribe(subscriber);
      if (admission !== "offline") return admission;
      yield* Effect.sleep("20 millis");
    }
    return "offline" as const;
  });

const changeOf = ({ update }: Notice) => (update === "accessChanged" ? update : update.data);

const receive = (queue: Queue.Queue<Notice, Done>, within: Duration.Input = "2 seconds") =>
  Queue.take(queue).pipe(
    Effect.timeoutOption(within),
    Effect.map((received) => Option.getOrNull(Option.map(received, changeOf))),
  );

describe("the backend-neutral update hub", () => {
  test("delivers a change only to subscribers of its organisation and project", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const payloads = yield* Queue.unbounded<string, Done>();
        const alice = yield* newSubscriber("alice", organisationA, [projectA]);
        const bob = yield* newSubscriber("bob", organisationA, [projectB]);
        const carol = yield* newSubscriber("carol", organisationB, [projectB]);
        yield* withHub(sourceOf(payloads), (hub) =>
          Effect.gen(function* () {
            expect(yield* admit(hub, alice)).toMatchObject({ resumed: false });
            expect(yield* admit(hub, bob)).toMatchObject({ resumed: false });
            expect(yield* admit(hub, carol)).toMatchObject({ resumed: false });

            yield* Queue.offer(payloads, change({ identifier: "ALPHA-1" }));
            yield* Queue.offer(payloads, change({ projectId: projectB, identifier: "BETA-1" }));
            // Its delivery proves the consumer has handled every payload above.
            yield* Queue.offer(payloads, change({ identifier: "ALPHA-2" }));

            expect(yield* receive(alice.queue)).toMatchObject({ identifier: "ALPHA-1" });
            expect(yield* receive(alice.queue)).toMatchObject({ identifier: "ALPHA-2" });
            expect(yield* receive(bob.queue)).toMatchObject({ identifier: "BETA-1" });
            expect(yield* receive(carol.queue, "20 millis")).toBeNull();
          }),
        );
      }),
    );
  });

  test("ignores a payload it cannot decode and keeps listening", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const payloads = yield* Queue.unbounded<string, Done>();
        const alice = yield* newSubscriber("alice", organisationA, [projectA]);
        yield* withHub(sourceOf(payloads), (hub) =>
          Effect.gen(function* () {
            expect(yield* admit(hub, alice)).toMatchObject({ resumed: false });
            yield* Queue.offer(payloads, "not a notification");
            yield* Queue.offer(payloads, change({ identifier: "ALPHA-1" }));

            expect(yield* receive(alice.queue)).toMatchObject({ identifier: "ALPHA-1" });
          }),
        );
      }),
    );
  });

  test("closes existing subscriptions when the source is lost", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const payloads = yield* Queue.unbounded<string, Done>();
        const alice = yield* newSubscriber("alice", organisationA, [projectA]);
        yield* withHub(sourceOf(payloads), (hub) =>
          Effect.gen(function* () {
            expect(yield* admit(hub, alice)).toMatchObject({ resumed: false });

            yield* Queue.end(payloads);

            const taken = yield* Queue.take(alice.queue).pipe(
              Effect.timeoutOption("2 seconds"),
              Effect.exit,
            );
            expect(Exit.isFailure(taken)).toBe(true);
          }),
        );
      }),
    );
  });

  test("reports offline from the last source failure and resumes on retry", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const payloads = yield* Queue.unbounded<string, Done>();
        const gate = yield* Deferred.make<void>();
        let attempts = 0;
        const source = IssueChangeSource.of({
          open: () => {
            attempts += 1;
            return attempts === 1
              ? Effect.fail(new Error("The change source is down."))
              : Deferred.await(gate).pipe(Effect.as(Stream.fromQueue(payloads)));
          },
        });
        const alice = yield* newSubscriber("alice", organisationA, [projectA]);
        yield* withHub(source, (hub) =>
          Effect.gen(function* () {
            expect(hub.subscribe(alice)).toBe("offline");

            yield* Deferred.succeed(gate, void 0);
            expect(yield* admit(hub, alice)).toMatchObject({ resumed: false });

            yield* Queue.offer(payloads, change({ identifier: "ALPHA-1" }));
            expect(yield* receive(alice.queue)).toMatchObject({ identifier: "ALPHA-1" });
          }),
        );
      }),
    );
  });

  test("an access change reaches only its organisation and marks its revision", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const payloads = yield* Queue.unbounded<string, Done>();
        const alice = yield* newSubscriber("alice", organisationA, [projectA]);
        const accessOnly = yield* newSubscriber("access-only", organisationA, []);
        const carol = yield* newSubscriber("carol", organisationB, [projectB]);
        yield* withHub(sourceOf(payloads), (hub) =>
          Effect.gen(function* () {
            expect(yield* admit(hub, alice)).toMatchObject({ resumed: false });
            expect(yield* admit(hub, accessOnly)).toMatchObject({ resumed: false });
            expect(yield* admit(hub, carol)).toMatchObject({ resumed: false });

            yield* Queue.offer(payloads, change({ identifier: "ALPHA-1" }));
            yield* Queue.offer(payloads, accessChanged(organisationA));
            yield* Queue.offer(payloads, change({ identifier: "ALPHA-2" }));

            expect(yield* receive(alice.queue)).toMatchObject({ identifier: "ALPHA-1" });
            expect(yield* receive(alice.queue)).toBe("accessChanged");
            expect(alice.accessRevision).toBe(1);
            expect(yield* receive(alice.queue)).toMatchObject({ identifier: "ALPHA-2" });

            // A subscriber with no projects hears access changes but never issue changes.
            expect(yield* receive(accessOnly.queue)).toBe("accessChanged");
            expect(yield* receive(accessOnly.queue, "20 millis")).toBeNull();

            expect(carol.accessRevision).toBe(0);
            expect(yield* receive(carol.queue, "20 millis")).toBeNull();
          }),
        );
      }),
    );
  });
});
