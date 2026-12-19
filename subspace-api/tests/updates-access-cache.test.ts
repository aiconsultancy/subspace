import { describe, expect, test } from "bun:test";
import { Effect, Queue, Stream } from "effect";
import {
  type Access,
  type IssueChange,
  type StreamSubscriber,
  subscriberChangesStream,
  type Update,
} from "../src/updates";

const ORG = "00000000-0000-4000-8000-000000000001";
const USER = "00000000-0000-4000-8000-000000000002";
const VISIBLE_PROJECT = "00000000-0000-4000-8000-000000000010";
const HIDDEN_PROJECT = "00000000-0000-4000-8000-000000000011";
const ISSUE_ID = "00000000-0000-4000-8000-000000000020";

const issueChange = (overrides: Partial<IssueChange> = {}): IssueChange => ({
  projectKey: "VIS",
  issueId: ISSUE_ID,
  identifier: "VIS-1",
  parentIdentifier: "VIS-0",
  version: 2,
  action: "issueUpdated",
  actorType: "human",
  occurredAt: "2026-12-02T09:00:00.000Z",
  ...overrides,
});

describe("SSE subscriber access caching", () => {
  test("delivers repeated events from cached policy without re-querying access or parent visibility", async () => {
    const events = await Effect.runPromise(
      Effect.gen(function* () {
        const queue = yield* Queue.dropping<Update, import("effect/Cause").Done>(16);
        const subscriber: StreamSubscriber = {
          organisationId: ORG,
          memberId: USER,
          projects: new Set([VISIBLE_PROJECT]),
          accessRevision: 0,
          queue,
        };
        const initialAccess: Access = {
          mode: "scoped",
          isAdmin: false,
          fingerprint: "scoped:v1",
          projects: new Set([VISIBLE_PROJECT]),
          readableProjects: new Set([VISIBLE_PROJECT]),
          data: null,
        };
        let accessReads = 0;
        let issueLookups = 0;
        const stream = subscriberChangesStream(
          subscriber,
          { access: initialAccess, revision: 0 },
          () =>
            Effect.sync(() => {
              accessReads++;
              return initialAccess;
            }),
          (update) =>
            Effect.sync(() => {
              issueLookups++;
              return update.data;
            }),
        );

        Queue.offerUnsafe(queue, {
          event: "issueChanged",
          projectId: VISIBLE_PROJECT,
          parentProjectId: VISIBLE_PROJECT,
          data: issueChange({ version: 2, parentIdentifier: "VIS-0" }),
        });
        Queue.offerUnsafe(queue, {
          event: "issueChanged",
          projectId: VISIBLE_PROJECT,
          parentProjectId: HIDDEN_PROJECT,
          data: issueChange({ version: 3, parentIdentifier: "HID-9" }),
        });
        Queue.offerUnsafe(queue, {
          event: "projectEvidenceChanged",
          projectId: VISIBLE_PROJECT,
          trackerProjectId: VISIBLE_PROJECT,
          data: { projectKey: "VIS" },
        });
        Queue.offerUnsafe(queue, {
          event: "projectEvidenceChanged",
          projectId: VISIBLE_PROJECT,
          trackerProjectId: HIDDEN_PROJECT,
          data: { projectKey: "VIS" },
        });
        Queue.endUnsafe(queue);

        const delivered = yield* Stream.runCollect(stream);
        expect(accessReads).toBe(0);
        expect(issueLookups).toBe(0);
        return delivered;
      }),
    );

    expect(events).toHaveLength(3);
    expect(events[0]).toContain('"parentIdentifier":"VIS-0"');
    expect(events[1]).toContain('"parentIdentifier":null');
    expect(events[2]).toContain("event: projectEvidenceChanged");
  });

  test("invalidates cached policy immediately on accessChanged and stops delivery to revoked subscribers", async () => {
    const events = await Effect.runPromise(
      Effect.gen(function* () {
        const queue = yield* Queue.dropping<Update, import("effect/Cause").Done>(16);
        const subscriber: StreamSubscriber = {
          organisationId: ORG,
          memberId: USER,
          projects: new Set([VISIBLE_PROJECT]),
          accessRevision: 0,
          queue,
        };
        const granted: Access = {
          mode: "scoped",
          isAdmin: false,
          fingerprint: "scoped:granted",
          projects: new Set([VISIBLE_PROJECT]),
          readableProjects: new Set([VISIBLE_PROJECT]),
          data: null,
        };
        const revoked: Access = {
          mode: "scoped",
          isAdmin: false,
          fingerprint: "scoped:revoked",
          projects: new Set(),
          readableProjects: new Set(),
          data: null,
        };
        let currentAccess = granted;
        let accessReads = 0;

        const stream = subscriberChangesStream(
          subscriber,
          { access: granted, revision: 0 },
          () =>
            Effect.sync(() => {
              accessReads++;
              return currentAccess;
            }),
          (update) => Effect.succeed(update.data),
        );

        // First event uses cached access.
        Queue.offerUnsafe(queue, {
          event: "issueChanged",
          projectId: VISIBLE_PROJECT,
          parentProjectId: null,
          data: issueChange({ version: 2, parentIdentifier: null }),
        });

        // Revoke access and notify the subscriber as UpdateHub does.
        currentAccess = revoked;
        subscriber.accessRevision++;
        Queue.offerUnsafe(queue, "accessChanged");

        // Subsequent event for the revoked project must never be delivered.
        Queue.offerUnsafe(queue, {
          event: "issueChanged",
          projectId: VISIBLE_PROJECT,
          parentProjectId: null,
          data: issueChange({ version: 3, parentIdentifier: null }),
        });
        Queue.endUnsafe(queue);

        const delivered = yield* Stream.runCollect(stream);
        // Once for the stale queued event that saw accessRevision advance, and once for the
        // preserved "accessChanged" hint re-enqueued after clearing the queue.
        expect(accessReads).toBe(2);
        expect(subscriber.projects.size).toBe(0);
        return delivered;
      }),
    );

    // Because accessRevision was already bumped before the first event was pulled,
    // the stream refreshes immediately, emits accessChanged, and drops queued/stale payloads.
    expect(events).toEqual(["event: accessChanged\ndata: null\n\n"]);
  });

  test("delivers before revocation and stops after an in-flight accessChanged invalidation", async () => {
    const events = await Effect.runPromise(
      Effect.gen(function* () {
        const queue = yield* Queue.dropping<Update, import("effect/Cause").Done>(16);
        const subscriber: StreamSubscriber = {
          organisationId: ORG,
          memberId: USER,
          projects: new Set([VISIBLE_PROJECT]),
          accessRevision: 0,
          queue,
        };
        const granted: Access = {
          mode: "scoped",
          isAdmin: false,
          fingerprint: "scoped:granted",
          projects: new Set([VISIBLE_PROJECT]),
          readableProjects: new Set([VISIBLE_PROJECT]),
          data: null,
        };
        const revoked: Access = {
          mode: "scoped",
          isAdmin: false,
          fingerprint: "scoped:revoked",
          projects: new Set(),
          readableProjects: new Set(),
          data: null,
        };
        let currentAccess = granted;
        let accessReads = 0;

        const stream = subscriberChangesStream(
          subscriber,
          { access: granted, revision: 0 },
          () =>
            Effect.sync(() => {
              accessReads++;
              return currentAccess;
            }),
          (update) => Effect.succeed(update.data),
        );

        const received: string[] = [];
        Queue.offerUnsafe(queue, {
          event: "issueChanged",
          projectId: VISIBLE_PROJECT,
          parentProjectId: null,
          data: issueChange({ version: 2, parentIdentifier: null }),
        });

        yield* Stream.runForEach(stream, (event) =>
          Effect.sync(() => {
            received.push(event);
            if (received.length === 1) {
              // Revoke after the first cached event is delivered.
              currentAccess = revoked;
              subscriber.accessRevision++;
              Queue.offerUnsafe(queue, "accessChanged");
            } else if (received.length === 2) {
              // Attempt another event after revocation, then end the stream.
              Queue.offerUnsafe(queue, {
                event: "issueChanged",
                projectId: VISIBLE_PROJECT,
                parentProjectId: null,
                data: issueChange({ version: 3, parentIdentifier: null }),
              });
              Queue.endUnsafe(queue);
            }
          }),
        );

        expect(accessReads).toBe(1);
        expect(subscriber.projects.size).toBe(0);
        return received;
      }),
    );

    expect(events).toHaveLength(2);
    expect(events[0]).toContain('"version":2');
    expect(events[1]).toBe("event: accessChanged\ndata: null\n\n");
  });

  test("falls back to current placement check for issueMoved notices and passes refreshed isAdmin", async () => {
    const events = await Effect.runPromise(
      Effect.gen(function* () {
        const queue = yield* Queue.dropping<Update, import("effect/Cause").Done>(16);
        const subscriber: StreamSubscriber = {
          organisationId: ORG,
          memberId: USER,
          projects: new Set([VISIBLE_PROJECT]),
          accessRevision: 0,
          queue,
        };
        const demoted: Access = {
          mode: "scoped",
          isAdmin: false,
          fingerprint: "scoped:member",
          projects: new Set([VISIBLE_PROJECT]),
          readableProjects: new Set([VISIBLE_PROJECT]),
          data: null,
        };
        const seenAdminFlags: boolean[] = [];
        const stream = subscriberChangesStream(
          subscriber,
          { access: demoted, revision: 0 },
          () => Effect.succeed(demoted),
          (update, _visible, isAdmin) =>
            Effect.sync(() => {
              seenAdminFlags.push(isAdmin);
              if (update.data.action === "issueMoved") return null;
              return {
                ...update.data,
                parentIdentifier: isAdmin ? update.data.parentIdentifier : null,
              };
            }),
        );

        // Source-side move notice carrying destination identifier must never bypass placement check.
        Queue.offerUnsafe(queue, {
          event: "issueChanged",
          projectId: VISIBLE_PROJECT,
          currentProjectId: HIDDEN_PROJECT,
          parentProjectId: null,
          data: issueChange({ action: "issueMoved", identifier: "HID-42", parentIdentifier: null }),
        });
        // PostgreSQL-style parent-bearing notice without parentProjectId must receive refreshed isAdmin=false.
        Queue.offerUnsafe(queue, {
          event: "issueChanged",
          projectId: VISIBLE_PROJECT,
          data: issueChange({
            action: "issueUpdated",
            identifier: "VIS-2",
            parentIdentifier: "HID-9",
          }),
        });
        Queue.endUnsafe(queue);

        const delivered = yield* Stream.runCollect(stream);
        expect(seenAdminFlags).toEqual([false, false]);
        return delivered;
      }),
    );

    expect(events).toHaveLength(1);
    expect(events[0]).toContain('"identifier":"VIS-2"');
    expect(events[0]).toContain('"parentIdentifier":null');
    expect(events[0]).not.toContain("HID-42");
  });

  test("refreshes cached access when an external SQLite writer increments data_version", async () => {
    const events = await Effect.runPromise(
      Effect.gen(function* () {
        const queue = yield* Queue.dropping<Update, import("effect/Cause").Done>(16);
        const subscriber: StreamSubscriber = {
          organisationId: ORG,
          memberId: USER,
          projects: new Set([VISIBLE_PROJECT]),
          accessRevision: 0,
          queue,
        };
        const granted: Access = {
          mode: "scoped",
          isAdmin: false,
          fingerprint: "scoped:active",
          projects: new Set([VISIBLE_PROJECT]),
          readableProjects: new Set([VISIBLE_PROJECT]),
          data: null,
        };
        const deactivated: Access = {
          mode: "scoped",
          isAdmin: false,
          fingerprint: "scoped:deactivated",
          projects: new Set(),
          readableProjects: new Set(),
          data: null,
        };
        let externalVersion = 1;
        let currentAccess = granted;
        let accessReads = 0;

        const stream = subscriberChangesStream(
          subscriber,
          { access: granted, revision: 0, externalVersion: 1 },
          () =>
            Effect.sync(() => {
              accessReads++;
              return currentAccess;
            }),
          (update) => Effect.succeed(update.data),
          () => Effect.sync(() => externalVersion),
        );

        const received: string[] = [];
        Queue.offerUnsafe(queue, {
          event: "issueChanged",
          projectId: VISIBLE_PROJECT,
          currentProjectId: VISIBLE_PROJECT,
          parentProjectId: null,
          data: issueChange({ version: 2, parentIdentifier: null }),
        });

        yield* Stream.runForEach(stream, (event) =>
          Effect.sync(() => {
            received.push(event);
            if (received.length === 1) {
              // Simulate out-of-process CLI deactivation advancing SQLite data_version without accessChanged.
              currentAccess = deactivated;
              externalVersion = 2;
              Queue.offerUnsafe(queue, {
                event: "issueChanged",
                projectId: VISIBLE_PROJECT,
                currentProjectId: VISIBLE_PROJECT,
                parentProjectId: null,
                data: issueChange({ version: 3, parentIdentifier: null }),
              });
              Queue.endUnsafe(queue);
            }
          }),
        );

        expect(accessReads).toBe(1);
        expect(subscriber.projects.size).toBe(0);
        return received;
      }),
    );

    expect(events).toHaveLength(2);
    expect(events[0]).toContain('"version":2');
    expect(events[1]).toBe("event: accessChanged\ndata: null\n\n");
  });
});
