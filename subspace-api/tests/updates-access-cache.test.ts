import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Effect, Queue, Stream } from "effect";
import { SelectedDatabase } from "../src/db/selected";
import { openSqlite } from "../src/db/sqlite";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import {
  type Access,
  type IssueChange,
  readAccessVersionOnBackend,
  type Subscriber,
  subscriberChangesStream as changesStream,
  type Notice,
  type Update,
  visibleIssueOnBackend,
} from "../src/updates";
import { isolatedSqliteDatabase } from "./local-sqlite";

const ORG = "00000000-0000-4000-8000-000000000001";
const USER = "00000000-0000-4000-8000-000000000002";
const VISIBLE_PROJECT = "00000000-0000-4000-8000-000000000010";
const HIDDEN_PROJECT = "00000000-0000-4000-8000-000000000011";
const ISSUE_ID = "00000000-0000-4000-8000-000000000020";

const offer = (queue: Subscriber["queue"], update: Update) =>
  Queue.offerUnsafe(queue, { seq: 1, organisationId: ORG, update });

/** The events of a stream, without the position after each. */
const subscriberChangesStream = <E, R>(...args: Parameters<typeof changesStream<E, R>>) =>
  changesStream(...args).pipe(
    Stream.filter((frame) => frame.startsWith("event:")),
    Stream.map((frame) => frame.replace(/^id: .*\n/mu, "")),
  );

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
  test("delivers repeated events from cached policy while revalidating scoped issue placement", async () => {
    const events = await Effect.runPromise(
      Effect.gen(function* () {
        const queue = yield* Queue.dropping<Notice, import("effect/Cause").Done>(16);
        const subscriber: Subscriber = {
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
          { run: "", access: initialAccess, revision: 0 },
          () =>
            Effect.sync(() => {
              accessReads++;
              return initialAccess;
            }),
          (update, visible) =>
            Effect.sync(() => {
              issueLookups++;
              return {
                ...update.data,
                parentIdentifier:
                  update.data.parentIdentifier === "VIS-0" && visible.includes(VISIBLE_PROJECT)
                    ? update.data.parentIdentifier
                    : null,
              };
            }),
        );

        offer(queue, {
          event: "issueChanged",
          projectId: VISIBLE_PROJECT,
          data: issueChange({ version: 2, parentIdentifier: "VIS-0" }),
        });
        offer(queue, {
          event: "issueChanged",
          projectId: VISIBLE_PROJECT,
          data: issueChange({ version: 3, parentIdentifier: "HID-9" }),
        });
        offer(queue, {
          event: "projectEvidenceChanged",
          projectId: VISIBLE_PROJECT,
          trackerProjectId: VISIBLE_PROJECT,
          data: { projectKey: "VIS" },
        });
        offer(queue, {
          event: "projectEvidenceChanged",
          projectId: VISIBLE_PROJECT,
          trackerProjectId: HIDDEN_PROJECT,
          data: { projectKey: "VIS" },
        });
        Queue.endUnsafe(queue);

        const delivered = yield* Stream.runCollect(stream);
        expect(accessReads).toBe(0);
        expect(issueLookups).toBe(2);
        return delivered;
      }),
    );

    expect(events).toHaveLength(3);
    expect(events[0]).toContain('"parentIdentifier":"VIS-0"');
    expect(events[1]).toContain('"parentIdentifier":null');
    expect(events[2]).toContain("event: projectEvidenceChanged");
  });

  test("takes in a project that is new to an administrator whose own access is as it was", async () => {
    const queue = await Effect.runPromise(Queue.dropping<Notice, import("effect/Cause").Done>(16));
    const subscriber: Subscriber = {
      organisationId: ORG,
      memberId: USER,
      projects: new Set([VISIBLE_PROJECT]),
      accessRevision: 0,
      queue,
    };
    const access: Access = {
      mode: "scoped",
      isAdmin: true,
      fingerprint: "scoped:admin",
      projects: new Set([VISIBLE_PROJECT]),
      readableProjects: new Set([VISIBLE_PROJECT]),
      data: null,
    };
    const stream = subscriberChangesStream(
      subscriber,
      { run: "", access, revision: 0 },
      () =>
        Effect.succeed({
          ...access,
          readableProjects: new Set([VISIBLE_PROJECT, HIDDEN_PROJECT]),
        }),
      (update) => Effect.succeed(update.data),
    );
    // The change of a tracker's evidence shows only to who can read the tracker.
    const evidence: Update = {
      event: "projectEvidenceChanged",
      projectId: VISIBLE_PROJECT,
      trackerProjectId: HIDDEN_PROJECT,
      data: { projectKey: "VIS" },
    };
    for (const update of [evidence, "accessChanged", evidence] as const) offer(queue, update);
    Queue.endUnsafe(queue);

    expect(await Effect.runPromise(Stream.runCollect(stream))).toEqual([
      "event: directoryChanged\ndata: null\n\n",
      'event: projectEvidenceChanged\ndata: {"projectKey":"VIS"}\n\n',
    ]);
  });

  test("delivers admin issue updates without access or issue placement lookups", async () => {
    const events = await Effect.runPromise(
      Effect.gen(function* () {
        const queue = yield* Queue.dropping<Notice, import("effect/Cause").Done>(16);
        const subscriber: Subscriber = {
          organisationId: ORG,
          memberId: USER,
          projects: new Set([VISIBLE_PROJECT]),
          accessRevision: 0,
          queue,
        };
        const adminAccess: Access = {
          mode: "scoped",
          isAdmin: true,
          fingerprint: "scoped:admin",
          projects: new Set([VISIBLE_PROJECT]),
          readableProjects: new Set([VISIBLE_PROJECT, HIDDEN_PROJECT]),
          data: null,
        };
        let accessReads = 0;
        let issueLookups = 0;
        const stream = subscriberChangesStream(
          subscriber,
          { run: "", access: adminAccess, revision: 0 },
          () =>
            Effect.sync(() => {
              accessReads++;
              return adminAccess;
            }),
          (update) =>
            Effect.sync(() => {
              issueLookups++;
              return update.data;
            }),
        );

        offer(queue, {
          event: "issueChanged",
          projectId: VISIBLE_PROJECT,
          data: issueChange({ version: 2, parentIdentifier: "HID-9" }),
        });
        Queue.endUnsafe(queue);

        const delivered = yield* Stream.runCollect(stream);
        expect(accessReads).toBe(0);
        expect(issueLookups).toBe(0);
        return delivered;
      }),
    );

    expect(events).toHaveLength(1);
    expect(events[0]).toContain('"parentIdentifier":"HID-9"');
  });

  test.each(["issueChanged", "channelStatusChanged"] as const)(
    "invalidates cached policy immediately on accessChanged and drops a queued %s",
    async (event) => {
      const events = await Effect.runPromise(
        Effect.gen(function* () {
          const queue = yield* Queue.dropping<Notice, import("effect/Cause").Done>(16);
          const subscriber: Subscriber = {
            organisationId: ORG,
            memberId: USER,
            badges: true,
            projects: new Set([VISIBLE_PROJECT]),
            accessRevision: 0,
            queue,
          };
          const granted: Access = {
            mode: "scoped",
            isAdmin: false,
            fingerprint: "scoped:granted",
            operated: new Set([ORG]),
            projects: new Set([VISIBLE_PROJECT]),
            readableProjects: new Set([VISIBLE_PROJECT]),
            data: null,
          };
          const revoked: Access = {
            mode: "scoped",
            isAdmin: false,
            fingerprint: "scoped:revoked",
            operated: new Set(),
            projects: new Set(),
            readableProjects: new Set(),
            data: null,
          };
          let currentAccess = granted;
          let accessReads = 0;

          const stream = subscriberChangesStream(
            subscriber,
            { run: "", access: granted, revision: 0 },
            () =>
              Effect.sync(() => {
                accessReads++;
                return currentAccess;
              }),
            (update) => Effect.succeed(update.data),
          );

          // An event was already queued when the operator lost access.
          offer(
            queue,
            event === "channelStatusChanged"
              ? { event, fleetId: ORG, data: null }
              : {
                  event,
                  projectId: VISIBLE_PROJECT,
                  data: issueChange({ version: 2, parentIdentifier: null }),
                },
          );

          // Revoke access and notify the subscriber as UpdateHub does.
          currentAccess = revoked;
          subscriber.accessRevision++;
          offer(queue, "accessChanged");

          // Subsequent event for the revoked project must never be delivered.
          offer(queue, {
            event: "issueChanged",
            projectId: VISIBLE_PROJECT,
            data: issueChange({ version: 3, parentIdentifier: null }),
          });
          const delivered = yield* stream.pipe(Stream.take(1), Stream.runCollect);
          expect(accessReads).toBe(1);
          // The stale payloads were dropped and the access hint remains available for a fresh read.
          expect(yield* Queue.take(queue).pipe(Effect.timeout("2 seconds"))).toMatchObject({
            update: "accessChanged",
          });
          expect(Queue.sizeUnsafe(queue)).toBe(0);
          expect(subscriber.projects.size).toBe(0);
          return delivered;
        }),
      );

      // Because accessRevision was already bumped before the first event was pulled,
      // the stream refreshes immediately, emits accessChanged, and drops queued/stale payloads.
      expect(events).toEqual(["event: accessChanged\ndata: null\n\n"]);
    },
  );

  test("delivers before revocation and stops after an in-flight accessChanged invalidation", async () => {
    const events = await Effect.runPromise(
      Effect.gen(function* () {
        const queue = yield* Queue.dropping<Notice, import("effect/Cause").Done>(16);
        const subscriber: Subscriber = {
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
          { run: "", access: granted, revision: 0 },
          () =>
            Effect.sync(() => {
              accessReads++;
              return currentAccess;
            }),
          (update) => Effect.succeed(update.data),
        );

        const received: string[] = [];
        offer(queue, {
          event: "issueChanged",
          projectId: VISIBLE_PROJECT,
          data: issueChange({ version: 2, parentIdentifier: null }),
        });

        yield* Stream.runForEach(stream, (event) =>
          Effect.sync(() => {
            received.push(event);
            if (received.length === 1) {
              // Revoke after the first cached event is delivered.
              currentAccess = revoked;
              subscriber.accessRevision++;
              offer(queue, "accessChanged");
            } else if (received.length === 2) {
              // Attempt another event after revocation, then end the stream.
              offer(queue, {
                event: "issueChanged",
                projectId: VISIBLE_PROJECT,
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

  test("demoting an admin refreshes isAdmin and real visibleIssueOnBackend redacts hidden parent and move notices", async () => {
    const { path, drop } = await isolatedSqliteDatabase();
    try {
      const PARENT_ISSUE_ID = "00000000-0000-4000-8000-000000000021";
      const MOVED_ISSUE_ID = "00000000-0000-4000-8000-000000000022";
      const VIS_STATE = "00000000-0000-4000-8000-000000000031";
      const HID_STATE = "00000000-0000-4000-8000-000000000032";
      const seenAdminFlags: boolean[] = [];

      const events = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const db = yield* openSqlite(path);
            yield* db.insert(sqlite.organisations).values({
              id: ORG,
              provider: "workos",
              externalId: ORG,
            });
            yield* db.insert(sqlite.users).values({
              id: USER,
              organisationId: ORG,
              subject: "alice",
              email: "alice@example.com",
              displayName: "Alice",
              role: "member",
            });
            yield* db.insert(sqlite.projects).values([
              {
                id: VISIBLE_PROJECT,
                organisationId: ORG,
                key: "VIS",
                name: "Visible",
                leadId: USER,
                createdByUserId: USER,
                defaultStateId: VIS_STATE,
              },
              {
                id: HIDDEN_PROJECT,
                organisationId: ORG,
                key: "HID",
                name: "Hidden",
                leadId: USER,
                createdByUserId: USER,
                defaultStateId: HID_STATE,
              },
            ]);
            yield* db.insert(sqlite.states).values([
              {
                id: VIS_STATE,
                organisationId: ORG,
                projectId: VISIBLE_PROJECT,
                ...workflowStateNameValues({ name: "Todo" }),
                type: "unstarted",
                position: 1,
              },
              {
                id: HID_STATE,
                organisationId: ORG,
                projectId: HIDDEN_PROJECT,
                ...workflowStateNameValues({ name: "Todo" }),
                type: "unstarted",
                position: 1,
              },
            ]);
            yield* db.insert(sqlite.issues).values([
              {
                id: PARENT_ISSUE_ID,
                organisationId: ORG,
                projectId: HIDDEN_PROJECT,
                number: 9,
                identifier: "HID-9",
                ...issueTextValues({ title: "Hidden parent", summary: "" }),
                stateId: HID_STATE,
                createdById: USER,
              },
              {
                id: ISSUE_ID,
                organisationId: ORG,
                projectId: VISIBLE_PROJECT,
                parentId: PARENT_ISSUE_ID,
                number: 2,
                identifier: "VIS-2",
                ...issueTextValues({ title: "Visible child", summary: "" }),
                stateId: VIS_STATE,
                createdById: USER,
              },
              {
                id: MOVED_ISSUE_ID,
                organisationId: ORG,
                projectId: HIDDEN_PROJECT,
                number: 42,
                identifier: "HID-42",
                ...issueTextValues({ title: "Moved out", summary: "" }),
                stateId: HID_STATE,
                createdById: USER,
              },
            ]);

            const queue = yield* Queue.dropping<Notice, import("effect/Cause").Done>(16);
            const subscriber: Subscriber = {
              organisationId: ORG,
              memberId: USER,
              projects: new Set([VISIBLE_PROJECT]),
              accessRevision: 0,
              queue,
            };
            const adminInitial: Access = {
              mode: "scoped",
              isAdmin: true,
              fingerprint: "scoped:admin",
              projects: new Set([VISIBLE_PROJECT]),
              readableProjects: new Set([VISIBLE_PROJECT, HIDDEN_PROJECT]),
              data: null,
            };
            const demoted: Access = {
              mode: "scoped",
              isAdmin: false,
              fingerprint: "scoped:member",
              projects: new Set([VISIBLE_PROJECT]),
              readableProjects: new Set([VISIBLE_PROJECT]),
              data: null,
            };

            const stream = subscriberChangesStream(
              subscriber,
              { run: "", access: adminInitial, revision: 0 },
              () => Effect.succeed(demoted),
              (update, visible, isAdmin) => {
                seenAdminFlags.push(isAdmin);
                return visibleIssueOnBackend(ORG, isAdmin, update, visible);
              },
            ).pipe(
              Stream.provideService(SelectedDatabase, {
                backend: "sqlite",
                ...sqliteIssueActivity(db, () => Effect.void),
              }),
            );

            const received: string[] = [];
            // First event triggers demotion from admin (isAdmin=true) to member (isAdmin=false).
            subscriber.accessRevision = 1;
            offer(queue, "accessChanged");

            yield* Stream.runForEach(stream, (event) =>
              Effect.sync(() => {
                received.push(event);
                if (received.length === 1) {
                  // Source-side move notice for an issue now in HIDDEN_PROJECT must be dropped by real DB lookup.
                  offer(queue, {
                    event: "issueChanged",
                    projectId: VISIBLE_PROJECT,
                    data: issueChange({
                      issueId: MOVED_ISSUE_ID,
                      action: "issueMoved",
                      identifier: "HID-42",
                      parentIdentifier: null,
                    }),
                  });
                  // Notice for issue with hidden parent triggers real visibleIssueOnBackend lookup with refreshed isAdmin=false.
                  offer(queue, {
                    event: "issueChanged",
                    projectId: VISIBLE_PROJECT,
                    data: issueChange({
                      issueId: ISSUE_ID,
                      action: "issueUpdated",
                      identifier: "VIS-2",
                      parentIdentifier: "HID-9",
                    }),
                  });
                  Queue.endUnsafe(queue);
                }
              }),
            );
            return received;
          }),
        ),
      );

      expect(seenAdminFlags).toEqual([false, false]);
      expect(events).toHaveLength(2);
      expect(events[0]).toBe("event: accessChanged\ndata: null\n\n");
      expect(events[1]).toContain('"identifier":"VIS-2"');
      expect(events[1]).toContain('"parentIdentifier":null');
      expect(events[1]).not.toContain("HID-9");
      expect(events.join("")).not.toContain("HID-42");
    } finally {
      await drop();
    }
  });

  test("re-reads access per event when useCache is disabled so async revocation cannot leak queued updates", async () => {
    const events = await Effect.runPromise(
      Effect.gen(function* () {
        const queue = yield* Queue.dropping<Notice, import("effect/Cause").Done>(16);
        const subscriber: Subscriber = {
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
        let accessReads = 0;

        const stream = subscriberChangesStream(
          subscriber,
          { run: "", access: granted, revision: 0 },
          () =>
            Effect.sync(() => {
              accessReads++;
              // Revocation already committed in PostgreSQL before LISTEN delivered accessChanged.
              return revoked;
            }),
          (update) => Effect.succeed(update.data),
          undefined,
          false,
        );

        offer(queue, {
          event: "issueChanged",
          projectId: VISIBLE_PROJECT,
          data: issueChange({ version: 2, identifier: "VIS-SECRET", parentIdentifier: null }),
        });
        Queue.endUnsafe(queue);

        const delivered = yield* Stream.runCollect(stream);
        expect(accessReads).toBe(1);
        expect(subscriber.projects.size).toBe(0);
        return delivered;
      }),
    );

    expect(events).toEqual(["event: accessChanged\ndata: null\n\n"]);
  });

  test("refreshes cached access when an external SQLite writer increments data_version", async () => {
    const events = await Effect.runPromise(
      Effect.gen(function* () {
        const queue = yield* Queue.dropping<Notice, import("effect/Cause").Done>(16);
        const subscriber: Subscriber = {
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
          { run: "", access: granted, revision: 0, externalVersion: 1 },
          () =>
            Effect.sync(() => {
              accessReads++;
              return currentAccess;
            }),
          (update) => Effect.succeed(update.data),
          () => Effect.sync(() => externalVersion),
        );

        const received: string[] = [];
        offer(queue, {
          event: "issueChanged",
          projectId: VISIBLE_PROJECT,
          data: issueChange({ version: 2, parentIdentifier: null }),
        });

        yield* Stream.runForEach(stream, (event) =>
          Effect.sync(() => {
            received.push(event);
            if (received.length === 1) {
              // Simulate out-of-process CLI deactivation advancing SQLite data_version without accessChanged.
              currentAccess = deactivated;
              externalVersion = 2;
              offer(queue, {
                event: "issueChanged",
                projectId: VISIBLE_PROJECT,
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

  test("drops already-queued SQLite updates immediately on in-process publishAccessChanged before PubSub runs", async () => {
    const { path, drop } = await isolatedSqliteDatabase();
    try {
      const events = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const db = yield* openSqlite(path);
            const activity = sqliteIssueActivity(db, () => Effect.void);
            const selected = { backend: "sqlite" as const, ...activity };
            const queue = yield* Queue.dropping<Notice, import("effect/Cause").Done>(16);
            const subscriber: Subscriber = {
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
            const revoked: Access = {
              mode: "scoped",
              isAdmin: false,
              fingerprint: "scoped:revoked",
              projects: new Set(),
              readableProjects: new Set(),
              data: null,
            };
            let currentAccess = granted;
            const readVersion = () => readAccessVersionOnBackend(ORG);
            const initialVersion = yield* readVersion().pipe(
              Effect.provideService(SelectedDatabase, selected),
            );

            // Queue an update BEFORE revocation commits; PubSub never advances subscriber.accessRevision.
            offer(queue, {
              event: "issueChanged",
              projectId: VISIBLE_PROJECT,
              data: issueChange({ version: 4, identifier: "VIS-LEAK", parentIdentifier: null }),
            });
            Queue.endUnsafe(queue);

            // Commit an in-process revocation on the same SQLite connection via publishAccessChanged.
            yield* db.transaction(() =>
              Effect.gen(function* () {
                currentAccess = revoked;
                yield* activity.publishAccessChanged(ORG);
              }),
            );

            const stream = subscriberChangesStream(
              subscriber,
              { run: "", access: granted, revision: 0, externalVersion: initialVersion },
              () => Effect.sync(() => currentAccess),
              (update) => Effect.succeed(update.data),
              readVersion,
              true,
            ).pipe(Stream.provideService(SelectedDatabase, selected));

            return yield* Stream.runCollect(stream);
          }),
        ),
      );

      expect(events).toEqual(["event: accessChanged\ndata: null\n\n"]);
    } finally {
      await drop();
    }
  });

  test("drops an ordinary issueUpdated queued before the issue moved to an unreadable project", async () => {
    const { path, drop } = await isolatedSqliteDatabase();
    try {
      const events = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const db = yield* openSqlite(path);
            const activity = sqliteIssueActivity(db, () => Effect.void);
            const selected = { backend: "sqlite" as const, ...activity };

            const VIS_STATE = "00000000-0000-4000-8000-000000000031";
            const HID_STATE = "00000000-0000-4000-8000-000000000032";
            yield* db.insert(sqlite.organisations).values({
              id: ORG,
              provider: "workos",
              externalId: ORG,
            });
            yield* db.insert(sqlite.users).values({
              id: USER,
              organisationId: ORG,
              subject: "alice",
              email: "alice@example.com",
              displayName: "Alice",
              role: "member",
            });
            yield* db.insert(sqlite.projects).values([
              {
                id: VISIBLE_PROJECT,
                organisationId: ORG,
                key: "VIS",
                name: "Visible",
                leadId: USER,
                createdByUserId: USER,
                defaultStateId: VIS_STATE,
              },
              {
                id: HIDDEN_PROJECT,
                organisationId: ORG,
                key: "HID",
                name: "Hidden",
                leadId: USER,
                createdByUserId: USER,
                defaultStateId: HID_STATE,
              },
            ]);
            yield* db.insert(sqlite.states).values({
              id: HID_STATE,
              organisationId: ORG,
              projectId: HIDDEN_PROJECT,
              ...workflowStateNameValues({ name: "Open" }),
              type: "unstarted",
              position: 1,
            });
            // Issue is now placed in HIDDEN_PROJECT after a move.
            yield* db.insert(sqlite.issues).values({
              id: ISSUE_ID,
              organisationId: ORG,
              projectId: HIDDEN_PROJECT,
              identifier: "HID-1",
              number: 1,
              ...issueTextValues({ title: "Moved issue", summary: "" }),
              stateId: HID_STATE,
              createdById: USER,
            });

            const queue = yield* Queue.dropping<Notice, import("effect/Cause").Done>(16);
            const subscriber: Subscriber = {
              organisationId: ORG,
              memberId: USER,
              projects: new Set([VISIBLE_PROJECT]),
              accessRevision: 0,
              queue,
            };
            const scoped: Access = {
              mode: "scoped",
              isAdmin: false,
              fingerprint: "scoped:vis-only",
              projects: new Set([VISIBLE_PROJECT]),
              readableProjects: new Set([VISIBLE_PROJECT]),
              data: null,
            };
            let accessReads = 0;
            const readVersion = () => readAccessVersionOnBackend(ORG);
            const initialVersion = yield* readVersion().pipe(
              Effect.provideService(SelectedDatabase, selected),
            );

            // Ordinary update queued while the issue was still in VISIBLE_PROJECT.
            offer(queue, {
              event: "issueChanged",
              projectId: VISIBLE_PROJECT,
              data: issueChange({
                action: "issueUpdated",
                identifier: "VIS-1",
                parentIdentifier: null,
                version: 2,
              }),
            });
            Queue.endUnsafe(queue);

            const stream = subscriberChangesStream(
              subscriber,
              { run: "", access: scoped, revision: 0, externalVersion: initialVersion },
              () =>
                Effect.sync(() => {
                  accessReads++;
                  return scoped;
                }),
              (update, visible, admin) => visibleIssueOnBackend(ORG, admin, update, visible),
              readVersion,
              true,
            ).pipe(Stream.provideService(SelectedDatabase, selected));

            const delivered = yield* Stream.runCollect(stream);
            expect(accessReads).toBe(0);
            return delivered;
          }),
        ),
      );

      expect(events).toEqual([]);
    } finally {
      await drop();
    }
  });

  test("verifies scoped issue placement and snapshot version in one SQLite read with zero post-lookup DB reads", async () => {
    const { path, drop } = await isolatedSqliteDatabase();
    try {
      const VIS_STATE = "00000000-0000-4000-8000-000000000031";
      const HID_STATE = "00000000-0000-4000-8000-000000000032";
      const result = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const db = yield* openSqlite(path);
            const activity = sqliteIssueActivity(db, () => Effect.void);
            const selected = { backend: "sqlite" as const, ...activity };

            yield* db.insert(sqlite.organisations).values({
              id: ORG,
              provider: "workos",
              externalId: ORG,
            });
            yield* db.insert(sqlite.users).values({
              id: USER,
              organisationId: ORG,
              subject: "alice",
              email: "alice@example.com",
              displayName: "Alice",
              role: "member",
            });
            yield* db.insert(sqlite.projects).values([
              {
                id: VISIBLE_PROJECT,
                organisationId: ORG,
                key: "VIS",
                name: "Visible",
                leadId: USER,
                createdByUserId: USER,
                defaultStateId: VIS_STATE,
              },
              {
                id: HIDDEN_PROJECT,
                organisationId: ORG,
                key: "HID",
                name: "Hidden",
                leadId: USER,
                createdByUserId: USER,
                defaultStateId: HID_STATE,
              },
            ]);
            yield* db.insert(sqlite.states).values([
              {
                id: VIS_STATE,
                organisationId: ORG,
                projectId: VISIBLE_PROJECT,
                ...workflowStateNameValues({ name: "Open" }),
                type: "unstarted",
                position: 1,
              },
              {
                id: HID_STATE,
                organisationId: ORG,
                projectId: HIDDEN_PROJECT,
                ...workflowStateNameValues({ name: "Open" }),
                type: "unstarted",
                position: 1,
              },
            ]);
            const STAY_ISSUE_ID = "00000000-0000-4000-8000-000000000099";
            yield* db.insert(sqlite.issues).values([
              {
                id: ISSUE_ID,
                organisationId: ORG,
                projectId: VISIBLE_PROJECT,
                identifier: "VIS-1",
                number: 1,
                ...issueTextValues({ title: "Movable issue", summary: "" }),
                stateId: VIS_STATE,
                createdById: USER,
              },
              {
                id: STAY_ISSUE_ID,
                organisationId: ORG,
                projectId: VISIBLE_PROJECT,
                identifier: "VIS-2",
                number: 2,
                ...issueTextValues({ title: "Still-visible issue", summary: "" }),
                stateId: VIS_STATE,
                createdById: USER,
              },
            ]);

            const queue = yield* Queue.dropping<Notice, import("effect/Cause").Done>(16);
            const subscriber: Subscriber = {
              organisationId: ORG,
              memberId: USER,
              projects: new Set([VISIBLE_PROJECT]),
              accessRevision: 0,
              queue,
            };
            const scoped: Access = {
              mode: "scoped",
              isAdmin: false,
              fingerprint: "scoped:vis-only",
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
            let currentAccess = scoped;
            let standaloneVersionReads = 0;
            const initialVersion = yield* readAccessVersionOnBackend(ORG).pipe(
              Effect.provideService(SelectedDatabase, selected),
            );
            const readVersion = () =>
              Effect.sync(() => {
                standaloneVersionReads++;
              }).pipe(Effect.andThen(readAccessVersionOnBackend(ORG)));

            // 1. Visible issue update completes in one snapshot with zero standalone version reads.
            offer(queue, {
              event: "issueChanged",
              projectId: VISIBLE_PROJECT,
              data: issueChange({ version: 2, parentIdentifier: null }),
            });

            const received: string[] = [];
            const stream = subscriberChangesStream(
              subscriber,
              { run: "", access: scoped, revision: 0, externalVersion: initialVersion },
              () => Effect.sync(() => currentAccess),
              (update, visible, admin) => visibleIssueOnBackend(ORG, admin, update, visible),
              readVersion,
              true,
            ).pipe(Stream.provideService(SelectedDatabase, selected));

            yield* Stream.runForEach(stream, (event) =>
              Effect.gen(function* () {
                received.push(event);
                if (received.length === 1) {
                  // 2. Move ISSUE_ID out of VISIBLE_PROJECT without any external write; its update
                  // is dropped solely by visibleIssueOnBackend placement revalidation while the
                  // subsequent update for STAY_ISSUE_ID is still delivered on the same cached access.
                  yield* db
                    .update(sqlite.issues)
                    .set({ projectId: HIDDEN_PROJECT, stateId: HID_STATE })
                    .where(eq(sqlite.issues.id, ISSUE_ID));
                  offer(queue, {
                    event: "issueChanged",
                    projectId: VISIBLE_PROJECT,
                    data: issueChange({
                      issueId: ISSUE_ID,
                      version: 3,
                      identifier: "VIS-MOVED",
                      parentIdentifier: null,
                    }),
                  });
                  offer(queue, {
                    event: "issueChanged",
                    projectId: VISIBLE_PROJECT,
                    data: issueChange({
                      issueId: STAY_ISSUE_ID,
                      version: 4,
                      identifier: "VIS-STILL-VISIBLE",
                      parentIdentifier: null,
                    }),
                  });
                } else if (received.length === 2) {
                  // 3. Only after VIS-STILL-VISIBLE arrives (proving VIS-MOVED was suppressed by
                  // placement, not queue clearing), commit an external CLI deactivation and verify
                  // visibleIssueOnBackend detects PRAGMA data_version inside its own snapshot.
                  const external = yield* openSqlite(path);
                  yield* external
                    .update(sqlite.users)
                    .set({ active: false })
                    .where(eq(sqlite.users.id, USER));
                  currentAccess = revoked;
                  offer(queue, {
                    event: "issueChanged",
                    projectId: VISIBLE_PROJECT,
                    data: issueChange({
                      issueId: STAY_ISSUE_ID,
                      version: 5,
                      identifier: "VIS-AFTER-DEACTIVATE",
                      parentIdentifier: null,
                    }),
                  });
                  Queue.endUnsafe(queue);
                }
              }),
            );
            return { received, standaloneVersionReads };
          }),
        ),
      );

      // The only standalone version read comes from handleRefresh's mock resolveAccess (which does
      // not attach externalVersion like real sqliteStreamAccess does); neither the delivered events
      // nor the suppressed moved event nor the detected external deactivation did any post-lookup read.
      expect(result.standaloneVersionReads).toBe(1);
      expect(result.received).toHaveLength(3);
      expect(result.received[0]).toContain('"version":2');
      expect(result.received[1]).toContain("VIS-STILL-VISIBLE");
      expect(result.received[2]).toBe("event: accessChanged\ndata: null\n\n");
      expect(result.received.join("")).not.toContain("VIS-MOVED");
      expect(result.received.join("")).not.toContain("VIS-AFTER-DEACTIVATE");
    } finally {
      await drop();
    }
  });
});
