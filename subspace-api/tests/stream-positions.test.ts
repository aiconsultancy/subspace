import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Clock, Effect, Queue, Schema, Stream } from "effect";
import type { Done } from "effect/Cause";
import {
  IssueChangeSource,
  type Notice,
  StreamData,
  type Subscriber,
  UpdateHub,
  updateHubLayer,
} from "../src/updates";
import { parsePosition } from "../src/updates/positions";
import { updateEvents } from "./decision-collaboration-fixture";
import { type Caller, documentsStack, type DocumentsStack, type Engine } from "./documents-stack";
import { testDatabase } from "./entra-stack";

const id = (last: number) => `00000000-0000-4000-8000-${String(last).padStart(12, "0")}`;
const organisationId = id(1);
const [home, other] = [id(2), id(3)];
const [reader, fleet] = [id(4), id(5)];

const issue = (number: number, projectId = home) =>
  JSON.stringify({
    organisationId,
    projectId,
    projectKey: "HOME",
    issueId: id(number),
    identifier: `HOME-${number}`,
    parentIdentifier: null,
    version: 1,
    action: "issueUpdated",
    actorType: "human",
    occurredAt: "2026-12-02T09:00:00.000Z",
  });
const accessNotice = JSON.stringify({ organisationId, accessChanged: true });
const inboxNotice = JSON.stringify({ organisationId, inboxUserId: reader });
const fleetNotice = (fleetId: string) => JSON.stringify({ organisationId, fleetId });

type Hub = (typeof UpdateHub)["Service"];
type Send = (...payloads: string[]) => Effect.Effect<void>;

type Tools = {
  /** Returns once the hub has handled the notices. */
  readonly send: Send;
  /** Ends the listener. The hub starts another. */
  readonly loseListener: Effect.Effect<void>;
};

const withHub = (body: (hub: Hub, tools: Tools) => Effect.Effect<void>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      let payloads = yield* Queue.unbounded<string, Done>();
      const real = yield* Clock.Clock;
      const clock = Object.assign(Object.create(real), {
        // Before the hub starts another listener.
        sleep: () => Effect.void,
      }) as Clock.Clock;
      yield* Effect.gen(function* () {
        const hub = yield* UpdateHub;
        const handled = yield* join(hub, [id(9)]);
        const send: Send = (...notices) =>
          Queue.offerAll(payloads, [...notices, issue(9, id(9))]).pipe(
            Effect.andThen(Queue.take(handled.queue)),
            Effect.orDie,
            Effect.asVoid,
          );
        yield* body(hub, {
          send,
          loseListener: Effect.gen(function* () {
            const before = hub.position();
            const ended = payloads;
            payloads = yield* Queue.unbounded<string, Done>();
            yield* Queue.end(ended);
            while (hub.position() === before) yield* Effect.yieldNow;
          }),
        });
      }).pipe(
        Effect.provide(updateHubLayer({ perUser: 20, total: 20 })),
        Effect.provideService(Clock.Clock, clock),
        Effect.provideService(
          IssueChangeSource,
          IssueChangeSource.of({ open: () => Effect.sync(() => Stream.fromQueue(payloads)) }),
        ),
      );
    }),
  );

/** Opens a stream, from a position if one is given. */
const join = (hub: Hub, projects: readonly string[], from?: string | null, badges = false) =>
  Effect.gen(function* () {
    const queue = yield* Queue.dropping<Notice, Done>(128);
    const subscriber: Subscriber = {
      organisationId,
      memberId: reader,
      projects: new Set(projects),
      badges,
      accessRevision: 0,
      queue,
    };
    let admission = hub.subscribe(subscriber, parsePosition(from ?? undefined));
    while (admission === "offline") {
      yield* Effect.yieldNow;
      admission = hub.subscribe(subscriber, parsePosition(from ?? undefined));
    }
    if (admission === "full") throw new Error("The hub is full.");
    return { ...admission, subscriber, queue };
  });

const numbers = (queue: Queue.Queue<Notice, Done>) =>
  Effect.map(Queue.clear(queue), (notices) =>
    notices.map(({ update }) =>
      update !== "accessChanged" && update.event === "issueChanged"
        ? Number(update.data.identifier.slice(5))
        : update,
    ),
  );

const positionOf = ({ run, seq }: { run: string; seq: number }) => `${run}.${seq}.`;

test("a typed client reads each payload of the stream as what it is", () => {
  const decode = Schema.decodeUnknownSync(StreamData);
  const payloads = [
    null,
    { badges: true, resumed: true },
    { fleetId: fleet, count: 2 },
    { total: 1, groups: [{ type: "mentioned", from: "people", count: 1 }] },
  ];
  expect(payloads.map((payload) => decode(payload))).toEqual(payloads as never);
});

describe("a position in the update stream", () => {
  test("gives a client that returns what it missed, in order, and then what follows", () =>
    withHub((hub, { send }) =>
      Effect.gen(function* () {
        const first = yield* join(hub, [home]);
        yield* send(issue(1));
        const [heard] = yield* Queue.clear(first.queue);
        hub.remove(first.subscriber);
        yield* send(issue(2), issue(3, other), issue(4), issue(5, other));

        const now = parsePosition(hub.position()!)!.seq;
        const second = yield* join(hub, [home], positionOf({ ...first, seq: heard!.seq }));
        expect(second).toMatchObject({ resumed: true, seq: heard!.seq });
        yield* send(issue(6));
        const notices = yield* Queue.clear(second.queue);
        expect(notices.map(({ update }) => update)).toMatchObject(
          [2, 4, 6].map((number) => ({ data: { identifier: `HOME-${number}` } })),
        );

        // The last one that it missed takes it past the other project's, so only the sixth is new.
        expect(notices[1]!.seq).toBe(now);
        const third = yield* join(hub, [home], positionOf({ ...first, seq: notices[1]!.seq }));
        expect(yield* numbers(third.queue)).toEqual([6]);
        const fourth = yield* join(hub, [home], positionOf({ ...first, seq: notices[2]!.seq }));
        expect(fourth).toMatchObject({ resumed: true });
        expect(yield* numbers(fourth.queue)).toEqual([]);
      }),
    ));

  test("gives a page that adds a project what that project missed, whatever else is open", () =>
    withHub((hub, { send }) =>
      Effect.gen(function* () {
        const before = hub.position();
        const tab = yield* join(hub, [home]);
        yield* send(issue(1, other), issue(2));
        const added = yield* join(hub, [home, other], before);
        expect(yield* numbers(added.queue)).toEqual([1, 2]);
        expect(yield* numbers(tab.queue)).toEqual([2]);
      }),
    ));

  test("reads a count once, however often it changed, and says that access may have", () =>
    withHub((hub, { send }) =>
      Effect.gen(function* () {
        const before = hub.position();
        yield* send(
          ...Array.from({ length: 50 }, () => [
            inboxNotice,
            fleetNotice(fleet),
            accessNotice,
          ]).flat(),
          issue(1),
          fleetNotice(id(6)),
        );
        const tab = yield* join(hub, [home], before, true);
        expect(tab.subscriber.accessRevision).toBe(1);
        expect(yield* numbers(tab.queue)).toMatchObject([
          { event: "notificationsChanged" },
          { event: "channelStatusChanged", fleetId: fleet },
          "accessChanged",
          1,
          { event: "channelStatusChanged", fleetId: id(6) },
        ]);
      }),
    ));

  const burst = (count: number, project = home) =>
    Array.from({ length: count }, () => issue(1, project));
  const lost: [string, (tools: Tools) => Effect.Effect<void>][] = [
    ["it missed more than a stream holds", ({ send }) => send(...burst(65))],
    [
      "the notices since then are more than the hub keeps",
      ({ send }) => send(...burst(4096, other)),
    ],
    [
      "a newer API process sent what this one does not know",
      ({ send }) => send(JSON.stringify({ organisationId, somethingNew: true })),
    ],
    ["nobody listened for a time", ({ loseListener }) => loseListener],
  ];
  test.each(lost)("does not resume when %s", (_case, happen) =>
    withHub((hub, tools) =>
      Effect.gen(function* () {
        const before = hub.position();
        yield* tools.send(...burst(64));
        expect(yield* join(hub, [home], before)).toMatchObject({ resumed: true });
        yield* happen(tools);
        const tab = yield* join(hub, [home], before);
        expect(tab).toMatchObject({ resumed: false });
        expect(yield* numbers(tab.queue)).toEqual([]);
        // From here on it can resume again.
        expect(yield* join(hub, [home], positionOf(tab))).toMatchObject({ resumed: true });
      }),
    ),
  );

  test("does not resume in another process, or from what is not a position", () =>
    withHub((hub) =>
      Effect.gen(function* () {
        const elsewhere = yield* Effect.promise(async () => {
          let position: string | null = null;
          await withHub((another) =>
            Effect.sync(() => {
              position = another.position();
            }),
          );
          return position;
        });
        const { run, seq } = yield* join(hub, [home]);
        for (const from of [elsewhere, null, "", "42", `${run}.${seq + 1}.`])
          expect(yield* join(hub, [home], from)).toMatchObject({ resumed: false });
      }),
    ));
});

for (const engine of ["sqlite", "postgres"] satisfies Engine[]) {
  describe.skipIf(engine === "postgres" && !testDatabase)(`resuming a stream on ${engine}`, () => {
    let api: DocumentsStack;
    let projects: { id: string; key: string }[];
    let work: string;

    beforeAll(async () => {
      api = await documentsStack(engine);
      const more = await api.initiative("More");
      work = (await api.initiative("Work")).id;
      projects = [
        { ...(await api.project("NAV", work)), key: "NAV" },
        { ...(await api.project("OTH", more.id)), key: "OTH" },
      ];
    }, 60_000);
    afterAll(() => api?.close());

    /** Creates an issue and returns its identifier, once another client has heard of it. */
    async function change(key: string) {
      const control = updateEvents(await api.updates(key));
      expect(await control.next()).toMatchObject({ event: "ready" });
      const project = projects.find((item) => item.key === key)!;
      const { identifier } = await api.post<{ identifier: string }>(
        "/issues",
        { projectId: project.id, title: "An example", summary: "A summary." },
        api.admin,
        201,
      );
      while (!JSON.stringify(await control.next()).includes(identifier));
      await control.close();
      return identifier;
    }

    /** The first events of a stream, as many as asked for, and the position after them. */
    async function events(count: number, project: string, by: Caller, from?: string) {
      const response = await api.updates(project, by, from);
      expect(response.status).toBe(200);
      const stream = updateEvents(response);
      const received: unknown[] = [];
      while (received.length < count) received.push(await stream.next());
      await stream.close();
      return { received, position: stream.position() };
    }
    const issueChanged = (identifier: string) =>
      expect.objectContaining({
        event: "issueChanged",
        data: expect.objectContaining({ identifier }),
      });
    const resumed = { event: "ready", data: { resumed: true } };
    const lost = { event: "ready", data: null };
    const directoryChanged = { event: "directoryChanged", data: null };
    const setMode = (mode: string) =>
      api.run(`update organisations set initiative_access_mode = '${mode}'`);
    const accessChanged = { event: "accessChanged", data: null };
    const startOf = async (by: Caller) =>
      (await api.send("/me", by, "GET")).headers.get("Updates-Position")!;

    test("a page misses nothing between its first read and its stream, or between two streams", async () => {
      const start = await startOf(api.viewer);
      const first = await change("NAV");
      const opened = await events(2, "NAV", api.viewer, start);
      expect(opened.received).toEqual([resumed, issueChanged(first)]);

      await change("OTH");
      const quiet = await events(1, "NAV", api.viewer, opened.position);
      expect(quiet.received).toEqual([resumed]);

      const second = await change("NAV");
      const renewed = await events(2, "NAV", api.viewer, quiet.position);
      expect(renewed.received).toEqual([resumed, issueChanged(second)]);

      const unknown = await events(1, "NAV", api.viewer);
      expect(unknown.received).toEqual([lost]);
    });

    test.each(["scoped", "organisation"])(
      "a client that adds a project in %s mode hears nothing of its access when only somebody else's changed",
      async (mode) => {
        await setMode(mode);
        try {
          const by = api.contributor;
          const start = await startOf(by);
          const { position } = await events(1, "NAV", by, start);
          await api.grant(
            "initiatives",
            work,
            api.waiting,
            mode === "scoped" ? "viewer" : "contributor",
          );
          const added = await change("OTH");
          const hint = mode === "scoped" ? [] : [directoryChanged];
          const { received } = await events(
            2 + hint.length,
            "NAV&project=OTH",
            by,
            `${start},${position}`,
          );
          expect(received).toEqual([resumed, ...hint, issueChanged(added)]);
        } finally {
          await setMode("scoped");
        }
      },
    );

    test("a client whose access ended meanwhile hears of it, and of nothing that it cannot read", async () => {
      const start = await startOf(api.viewer);
      const { position } = await events(1, "NAV&project=OTH", api.viewer, start);
      const hidden = await change("OTH");
      const roster = `/initiatives/${(await api.call<{ initiativeId: string }>(200, "/projects/OTH")).initiativeId}/members`;
      const { version } = await api.call<{ version: number }>(200, roster);
      await api.call(200, `${roster}/${api.viewer.id}?version=${version}`, api.admin, "DELETE");
      const seen = await change("NAV");

      const refused = await api.updates("NAV&project=OTH", api.viewer, position);
      expect(refused.status).toBe(404);
      expect(await refused.text()).not.toContain(hidden);
      const told = await events(3, "NAV", api.viewer, position);
      expect(told.received).toEqual([resumed, accessChanged, issueChanged(seen)]);
      // Also where the events are lost, as in another process.
      const elsewhere = position.replace(/^\w+/u, "0123456789ab");
      const untold = await events(2, "NAV", api.viewer, elsewhere);
      expect(untold.received).toEqual([lost, accessChanged]);
      // The position from `/me` names no access, so the API makes no promise.
      const first = await events(2, "NAV", api.viewer, start);
      expect(first.received).toEqual([lost, issueChanged(seen)]);
    });

    test("whoever sees everything hears that a directory changed, also on a return", async () => {
      await setMode("organisation");
      try {
        const reader = updateEvents(await api.updates("NAV", api.contributor));
        expect(await reader.next()).toMatchObject({ event: "ready" });
        const before = reader.position();
        await api.project("NEW", null);
        expect(await reader.next()).toEqual(directoryChanged);
        await reader.close();
        const { received } = await events(2, "NAV", api.contributor, before);
        expect(received).toEqual([resumed, directoryChanged]);
      } finally {
        await setMode("scoped");
      }
    });

    test("a member hears of a project that moves only if what they may do there changes", async () => {
      const make = (name: string, ownerId: string, parentId?: string) =>
        api.post<{ id: string }>("/initiatives", { name, ownerId, parentId }, api.admin, 201);
      const owned = await make("Owned", api.contributor.id);
      const shared = await api.initiative("Shared");
      const viewed = await api.initiative("Viewed");
      await api.grant("initiatives", viewed.id, api.contributor, "viewer");
      const closed = await api.initiative("Closed");
      const below = await make("Below", api.owner.id, closed.id);
      const { version } = await api.call<{ version: number }>(200, `/initiatives/${closed.id}`);
      await api.call(200, `/initiatives/${closed.id}/archive`, api.admin, "POST", { version });
      const project = `/projects/${(await api.project("MOV", owned.id)).id}`;

      for (const [to, hears] of [
        [shared, false],
        [viewed, true],
        [shared, true],
        [owned, false],
        // Its parent is archived. Nothing moves out again before it is not.
        [below, true],
      ] as const) {
        const stream = updateEvents(await api.updates("NAV", api.contributor));
        try {
          expect(await stream.next()).toMatchObject({ event: "ready" });
          const before = stream.position();
          const current = await api.call<{ version: number }>(200, project);
          const input = { initiativeId: to.id, version: current.version };
          await api.call(200, `${project}/initiative`, api.admin, "PUT", input);
          // Something to hear either way.
          const next = issueChanged(await change("NAV"));
          const expected = hears ? accessChanged : next;
          expect(await stream.next()).toEqual(expected);
          const missed = await events(2, "NAV", api.contributor, before);
          expect(missed.received).toEqual([resumed, expected]);
        } finally {
          await stream.close();
        }
      }
    });

    const newFleet = (slug: string, name: string) =>
      api.post<{ id: string }>(
        "/fleets",
        { slug, name, ircHost: "irc.example.com", ircPort: 6697, ircTls: true },
        api.admin,
        201,
      );
    const newInitiative = (name: string) =>
      api.post("/initiatives", { name, ownerId: api.owner.id }, api.admin, 201);

    test.each(["a project", "an initiative"])(
      "an administrator with scoped access hears of %s that is new, and not that access changed",
      async (kind) => {
        const add = (key: string) =>
          kind === "a project" ? api.project(key, work) : newInitiative(key);
        const stream = updateEvents(await api.updates("NAV", api.admin));
        expect(await stream.next()).toMatchObject({ event: "ready" });
        await add("ADA");
        expect(await stream.next()).toEqual(directoryChanged);
        const before = stream.position();
        await stream.close();

        await add("ADB");
        const { received } = await events(2, "NAV", api.admin, before);
        expect(received).toEqual([resumed, directoryChanged]);
      },
    );

    test.each(["scoped", "organisation"])(
      "another name of a fleet is no change of access in %s mode, also between two streams",
      async (mode) => {
        // By name the other fleet is now the first and now the last.
        const fleet = await newFleet(`renamed-${mode}`, "Middle fleet");
        const beside = await newFleet(`beside-${mode}`, "Neighbour fleet");
        const rename = (name: string) =>
          api.call(200, `/fleets/${fleet.id}`, api.admin, "PATCH", { name });
        for (const { id: fleetId } of [fleet, beside])
          await api.run(`insert into fleet_access_grants (organisation_id, fleet_id, user_id, role)
            values ('${api.organisationId}', '${fleetId}', '${api.contributor.id}', 'observer')`);
        await setMode(mode);
        try {
          for (const by of [api.admin, api.contributor]) {
            const hint = mode === "organisation" || by === api.admin ? [directoryChanged] : [];
            const stream = updateEvents(await api.updates("NAV", by));
            expect(await stream.next()).toMatchObject({ event: "ready" });
            await rename("Zulu fleet");
            const live = await change("NAV");
            for (const expected of [...hint, issueChanged(live)])
              expect(await stream.next()).toEqual(expected);
            const before = stream.position();
            await stream.close();

            await rename("Alpha fleet");
            const missed = await change("NAV");
            const { received } = await events(2 + hint.length, "NAV", by, before);
            expect(received).toEqual([resumed, ...hint, issueChanged(missed)]);
          }
        } finally {
          await setMode("scoped");
        }
      },
    );

    test("a client hears of a change of access that sent no notice", async () => {
      const { id: fleetId } = await newFleet("example", "Example fleet");
      let { position } = await events(1, "NAV", api.viewer, await startOf(api.viewer));
      const org = api.organisationId;
      // The person gets a fleet, then another role there, and loses it.
      for (const sql of [
        `insert into fleet_access_grants (organisation_id, fleet_id, user_id, role)
          values ('${org}', '${fleetId}', '${api.viewer.id}', 'admiral')`,
        `update fleet_access_grants set role = 'observer' where fleet_id = '${fleetId}'`,
        `delete from fleet_access_grants where fleet_id = '${fleetId}'`,
      ]) {
        await api.run(sql);
        const told = await events(2, "NAV", api.viewer, position);
        expect(told.received).toEqual([resumed, accessChanged]);
        ({ position } = told);
      }
      const after = await change("NAV");
      const { received } = await events(2, "NAV", api.viewer, position);
      expect(received).toEqual([resumed, issueChanged(after)]);
    });
  });
}
