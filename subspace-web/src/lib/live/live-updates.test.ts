import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { apiErrorFor } from "@/lib/api/errors.ts";
import { LiveUpdates, readAheadMs, stallTimeoutMs } from "./live-updates.ts";

import type {
  LiveEvent,
  LiveStatus,
  LiveUpdatesOptions,
} from "./live-updates.ts";
import type { UpdateRequest, UpdateTransport } from "./transport.ts";

interface OpenStream {
  readonly request: UpdateRequest;
  readonly end: () => void;
  readonly fail: (error: unknown) => void;
  readonly send: (event: string, data?: string, id?: string) => void;
}

function fakeTransport() {
  const streams: OpenStream[] = [];

  const transport: UpdateTransport = {
    open: async (request) => {
      const { promise, resolve, reject } = Promise.withResolvers<undefined>();

      request.signal.addEventListener("abort", () => {
        resolve(undefined);
      });
      streams.push({
        request,
        end: () => {
          resolve(undefined);
        },
        fail: reject,
        send: (event, data = "null", id: string | null = null) => {
          request.onActivity();
          request.onEvent({ event, data, id });
        },
      });

      await promise;
    },
  };

  return { transport, streams };
}

function setup(overrides: Partial<LiveUpdatesOptions> = {}) {
  const { transport, streams } = fakeTransport();
  const events: LiveEvent[] = [];

  const options = {
    transport,
    reloadIdentity: vi.fn<LiveUpdatesOptions["reloadIdentity"]>(async () => {}),
    accessOnlyAllowed: () => false,
    readableKeys: () => null,
    reloadReadableKeys: vi.fn<LiveUpdatesOptions["reloadReadableKeys"]>(
      async () => null,
    ),
    onUnauthorised: vi.fn<LiveUpdatesOptions["onUnauthorised"]>(),
    onAccessRequired: vi.fn<LiveUpdatesOptions["onAccessRequired"]>(),
    random: () => 0.5,
    ...overrides,
  } satisfies LiveUpdatesOptions;

  const live = new LiveUpdates(options);

  live.subscribe((event) => events.push(event));

  return { live, streams, events, options };
}

const resumed = JSON.stringify({ resumed: true });

async function settle(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
}

/** An open stream, which goes on from its last event each time that `renew` ends it. */
async function openResumed(
  overrides: Partial<LiveUpdatesOptions> = {},
  projects = 1,
  first = resumed,
) {
  const session = setup({ startPosition: () => "start", ...overrides });
  const newest = () => session.streams.at(-1);

  session.live.start();
  session.live.watch(
    Array.from({ length: projects }, (_, index) => `P${String(index)}`),
  );
  await settle(250);
  newest()?.send("ready", first, "1");

  return {
    ...session,
    newest,
    sent: () => newest()?.request.after,
    renew: async (...events: (readonly [event: string, id: string])[]) => {
      for (const [event, id] of events) newest()?.send(event, "{}", id);

      newest()?.end();
      await settle();
      newest()?.send("ready", resumed);
    },
  };
}

describe("LiveUpdates", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("stays idle with nothing to watch outside scoped mode", async () => {
    const { live, streams } = setup();

    live.start();
    await settle();

    expect(live.getStatus()).toBe("idle");
    expect(streams).toHaveLength(0);
  });

  it("opens an access-only stream in scoped mode", async () => {
    const { live, streams } = setup({ accessOnlyAllowed: () => true });

    live.start();
    await settle();

    expect(streams[0]?.request.projectKeys).toStrictEqual([]);
    expect(live.getStatus()).toBe("connecting");
  });

  it("keeps the stream when a refresh would open the same one", async () => {
    const { live, streams } = setup({ accessOnlyAllowed: () => true });

    live.start();
    await settle();
    streams[0]?.send("ready");
    live.refresh();
    live.refresh();
    await settle(1000);

    expect(streams).toHaveLength(1);
    expect(streams[0]?.request.signal.aborted).toBe(false);
    expect(live.getStatus()).toBe("live");
  });

  it("opens or closes the access-only stream when the mode changes", async () => {
    let scoped = false;
    const { live, streams } = setup({ accessOnlyAllowed: () => scoped });

    live.start();
    await settle();
    scoped = true;
    live.refresh();
    await settle();

    expect(streams).toHaveLength(1);
    expect(streams[0]?.request.projectKeys).toStrictEqual([]);

    scoped = false;
    live.refresh();
    await settle();

    expect(streams[0]?.request.signal.aborted).toBe(true);
    expect(streams).toHaveLength(1);
    expect(live.getStatus()).toBe("idle");
  });

  it("watches the union of keys and goes live on ready", async () => {
    const { live, streams, events } = setup();

    live.start();
    live.watch(["plat", "MOB"]);
    live.watch(["PLAT"]);
    await settle(250);

    expect(streams).toHaveLength(1);
    expect(streams[0]?.request.projectKeys).toStrictEqual(["MOB", "PLAT"]);

    streams[0]?.send("ready");

    expect(live.getStatus()).toBe("live");
    expect(events).toStrictEqual([{ type: "ready", reconnected: false }]);
  });

  it("keeps a covering stream through navigation and reconnects for new projects", async () => {
    const { live, streams, options } = setup();
    live.start();
    const leave = live.watch(["PLAT", "MOB"]);
    await settle(250);
    streams[0]?.send("ready");
    leave();
    live.watch(["PLAT"]);
    await settle(250);
    expect(streams).toHaveLength(1);
    expect(streams[0]?.request.signal.aborted).toBe(false);
    expect(options.reloadIdentity).not.toHaveBeenCalled();
    live.watch(["WEB"]);
    await settle(251);
    expect(streams.at(-1)?.request.projectKeys).toStrictEqual(["PLAT", "WEB"]);
  });

  it("reconnects at once when the server ends the stream", async () => {
    const { live, streams, events } = setup();

    live.start();
    live.watch(["PLAT"]);
    await settle(250);
    streams[0]?.send("ready");
    streams[0]?.end();
    await settle();

    expect(live.getStatus()).toBe("reconnecting");
    expect(streams).toHaveLength(2);

    streams[1]?.send("ready");

    expect(events.at(-1)).toStrictEqual({ type: "ready", reconnected: true });
  });

  it("goes on from its last event", async () => {
    const { renew, sent, events } = await openResumed();

    await renew(["decisionChanged", "2"], ["message", "3"]);
    expect(sent()).toBe("3");
    expect(events.at(-1)).toStrictEqual({ type: "ready", reconnected: false });
  });

  it("sends an event from before a page began to read for a project that is new to the stream", async () => {
    const { live, newest, renew, sent } = await openResumed();

    await renew(["decisionChanged", "2"]);
    // The start of the session is before all that its first page read.
    live.watch(["MOB"]);
    await settle(251);
    expect(sent()).toBe("start,2");
    newest()?.send("ready", resumed, "3");

    await settle(readAheadMs / 3);
    newest()?.send("decisionChanged", "{}", "4");
    // Somebody sets the clock. No time has passed.
    vi.setSystemTime(Date.now() + readAheadMs * 9);
    await settle(readAheadMs / 3);
    newest()?.send("decisionChanged", "{}", "5");
    await settle(readAheadMs / 3);
    live.watch(["WEB"]);
    await settle(251);
    expect(sent()).toBe("3,5");

    // After a change of access everything is read again.
    newest()?.send("accessChanged", "null", "6");
    live.watch(["NEW"]);
    await settle(251);
    expect(sent()).toBe("6");
  });

  it("names only the access it knows when no event is old enough", async () => {
    const { live, renew, sent } = await openResumed({
      startPosition: () => null,
    });

    await renew(["decisionChanged", "2"]);
    live.watch(["MOB"]);
    await settle(251);
    expect(sent()).toBe(",2");
  });

  it.each([
    { what: "every 15 minutes", projects: 1, first: resumed, reads: [5, 10] },
    {
      what: "each time while it leaves projects out",
      projects: 65,
      first: resumed,
      reads: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    },
    {
      what: "once after a first stream that may have missed something",
      projects: 1,
      first: "null",
      reads: [1, 6],
    },
  ])("reads everything again $what", async ({ projects, first, reads }) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { events, newest, renew } = await openResumed({}, projects, first);

    for (let renewal = 1; renewal <= 10; renewal += 1) {
      for (let waited = 0; waited < 180_000; waited += 30_000) {
        newest()?.request.onActivity();
        await settle(30_000);
      }

      await renew();
    }

    const readies = events.filter((event) => event.type === "ready");

    expect(readies.map(({ reconnected }) => reconnected)).toStrictEqual(
      Array.from({ length: 11 }, (_, index) => reads.includes(index)),
    );
  });

  it("passes issue changes on and reloads identity for access changes", async () => {
    const { live, streams, events, options } = setup();

    live.start();
    live.watch(["PLAT"]);
    await settle(250);
    streams[0]?.send(
      "issueChanged",
      JSON.stringify({
        projectKey: "PLAT",
        identifier: "PLAT-1",
        issueId: "x",
        version: 2,
      }),
    );
    streams[0]?.send("accessChanged");
    streams[0]?.send("directoryChanged");
    await settle();

    expect(events.map((event) => event.type)).toStrictEqual([
      "issueChanged",
      "directoryChanged",
      "accessChanged",
    ]);
    expect(options.reloadIdentity).toHaveBeenCalledTimes(1);
  });

  it("tells a comment on a document from a new revision", async () => {
    const { live, streams, events } = setup();
    const documentId = "document-1";

    live.start();
    live.watch(["PLAT"]);
    await settle(250);

    for (const commentId of ["comment-1", null])
      streams[0]?.send(
        "documentChanged",
        JSON.stringify({ documentId, commentId }),
      );

    expect(events).toStrictEqual([
      { type: "documentChanged", documentId, commentId: "comment-1" },
      { type: "documentChanged", documentId, commentId: null },
    ]);
  });

  it("says what happened to a decision, where the API does", async () => {
    const { live, streams, events } = setup();
    const decisionId = "decision-1";

    live.start();
    live.watch(["PLAT"]);
    await settle(250);

    const identifier = "D-00001-PLAT";
    const comment = { decisionId, identifier, action: "comment.created" };

    for (const change of [comment, {}])
      streams[0]?.send("decisionChanged", JSON.stringify(change));

    expect(events).toStrictEqual([
      { type: "decisionChanged", ...comment },
      {
        type: "decisionChanged",
        decisionId: null,
        identifier: null,
        action: null,
      },
    ]);
  });

  it("backs off after a failure", async () => {
    const { live, streams } = setup();

    live.start();
    live.watch(["PLAT"]);
    await settle(250);
    streams[0]?.fail(apiErrorFor(503, null));
    await settle();

    expect(live.getStatus()).toBe("unavailable");

    await settle(1000);

    expect(streams).toHaveLength(2);
  });

  it("keeps the pushed counts through a routine reconnection, and not after a failure", async () => {
    const { live, streams } = setup();
    const badges = JSON.stringify({ badges: true });
    const changes: boolean[] = [];

    live.start();
    live.watch(["PLAT"]);
    await settle(250);
    streams[0]?.send("ready", badges);
    live.subscribeStatus(() => changes.push(live.hasBadges()));
    streams[0]?.end();
    await settle();
    streams[1]?.send("ready", badges);
    expect(changes).toStrictEqual([true, true]);

    streams[1]?.fail(apiErrorFor(503, null));
    await settle();
    expect(live.hasBadges()).toBe(false);
  });

  it("does not report a routine reconnection as a failure", async () => {
    const { live, streams } = setup();
    const statuses: LiveStatus[] = [];

    live.subscribeStatus(() => statuses.push(live.getStatus()));
    live.start();
    live.watch(["PLAT"]);
    await settle(250);
    streams[0]?.send("ready");
    streams[0]?.end();
    await settle();
    streams[1]?.send("ready");

    expect(statuses).toStrictEqual([
      "connecting",
      "live",
      "reconnecting",
      "live",
    ]);
  });

  it("stays unavailable through each retry until the server is ready", async () => {
    const { live, streams } = setup();

    live.start();
    live.watch(["PLAT"]);
    await settle(250);
    streams[0]?.send("ready");
    streams[0]?.end();
    await settle();

    const statuses: LiveStatus[] = [];

    live.subscribeStatus(() => statuses.push(live.getStatus()));
    streams[1]?.fail(apiErrorFor(503, null));
    await settle(1000);
    streams[2]?.fail(apiErrorFor(0, null));
    await settle(2000);

    expect(streams).toHaveLength(4);
    expect(statuses).toStrictEqual(["unavailable"]);

    streams[3]?.send("ready");

    expect(statuses).toStrictEqual(["unavailable", "live"]);
  });

  it("reports a stream that closes before it is ready", async () => {
    const { live, streams } = setup();

    live.start();
    live.watch(["PLAT"]);
    await settle(250);
    streams[0]?.end();
    await settle();

    expect(live.getStatus()).toBe("unavailable");

    await settle(1000);

    expect(streams).toHaveLength(2);
    expect(live.getStatus()).toBe("unavailable");
  });

  it("reports a connection that hangs until the stall limit", async () => {
    const { live, streams } = setup();

    live.start();
    live.watch(["PLAT"]);
    await settle(250);
    await settle(stallTimeoutMs - 1);

    expect(live.getStatus()).toBe("connecting");

    await settle(1);

    expect(streams[0]?.request.signal.aborted).toBe(true);
    expect(live.getStatus()).toBe("unavailable");
  });

  it("goes idle after a failure when nothing is watched any more", async () => {
    const { live, streams } = setup();

    live.start();
    const unwatch = live.watch(["PLAT"]);
    await settle(250);
    streams[0]?.fail(apiErrorFor(503, null));
    await settle();
    unwatch();
    await settle(250);

    expect(live.getStatus()).toBe("idle");
    expect(streams).toHaveLength(1);
  });

  it("reconnects a stream that goes silent", async () => {
    const { live, streams } = setup();

    live.start();
    live.watch(["PLAT"]);
    await settle(250);
    streams[0]?.send("ready");
    await settle(stallTimeoutMs + 1);

    expect(streams[0]?.request.signal.aborted).toBe(true);
    expect(streams).toHaveLength(2);
  });

  it("drops keys the directory already leaves out after a 404", async () => {
    const { live, streams, events } = setup({
      readableKeys: () => new Set(["PLAT"]),
    });

    live.start();
    live.watch(["PLAT", "OLD"]);
    await settle(250);
    streams[0]?.fail(apiErrorFor(404, null));
    await settle(250);

    expect(streams.at(-1)?.request.projectKeys).toStrictEqual(["PLAT"]);
    expect(events).toStrictEqual([]);
  });

  it.each([
    { position: "fresh", after: "fresh" },
    { position: null, after: undefined },
  ])(
    "announces an unexpected 404 once, drops what is gone and goes on from where the identity was read: $position",
    async ({ position, after }) => {
      const startPosition = vi
        .fn<() => string | null>()
        .mockReturnValueOnce("start")
        .mockReturnValue(position);

      const { newest, sent, renew, events, options } = await openResumed(
        {
          startPosition,
          readableKeys: () => new Set(["P0", "P1"]),
          reloadReadableKeys: vi.fn<LiveUpdatesOptions["reloadReadableKeys"]>(
            async () => new Set(["P0"]),
          ),
        },
        2,
      );

      await renew(["decisionChanged", "2"]);
      events.length = 0;
      newest()?.end();
      await settle();
      newest()?.fail(apiErrorFor(404, null));
      await settle(250);

      expect(events).toStrictEqual([{ type: "accessChanged" }]);
      expect(options.reloadReadableKeys).toHaveBeenCalledTimes(1);
      expect(newest()?.request.projectKeys).toStrictEqual(["P0"]);
      // The last event names the old access: from there the API tells of the change again.
      expect(sent()).toBe(after);
    },
  );

  it("reconnects after a 404 when the directory cannot be reloaded", async () => {
    const reloadReadableKeys = vi
      .fn<LiveUpdatesOptions["reloadReadableKeys"]>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(new Set(["PLAT"]));

    const { live, streams } = setup({
      readableKeys: () => new Set(["PLAT", "MOB"]),
      reloadReadableKeys,
    });

    live.start();
    live.watch(["PLAT", "MOB"]);
    await settle(250);
    streams[0]?.fail(apiErrorFor(404, null));
    await settle(1200);

    expect(streams).toHaveLength(2);

    streams[1]?.fail(apiErrorFor(404, null));
    await settle(250);

    expect(reloadReadableKeys).toHaveBeenCalledTimes(2);
    expect(streams.at(-1)?.request.projectKeys).toStrictEqual(["PLAT"]);
  });

  it("reconnects after a 404 when identity cannot be reloaded", async () => {
    const { live, streams } = setup({
      readableKeys: () => new Set(["PLAT"]),
      reloadIdentity: vi
        .fn<LiveUpdatesOptions["reloadIdentity"]>()
        .mockRejectedValueOnce(new Error("offline"))
        .mockResolvedValue(undefined),
    });

    live.start();
    live.watch(["PLAT"]);
    await settle(250);
    streams[0]?.fail(apiErrorFor(404, null));
    await settle(1200);

    expect(streams).toHaveLength(2);
  });

  it("tells the session after repeated 401s, and retries while it lasts", async () => {
    const { live, streams, options } = setup();

    live.start();
    live.watch(["PLAT"]);
    await settle(250);

    for (let round = 0; round < 3; round++) {
      streams.at(-1)?.fail(apiErrorFor(401, null));
      await settle(30_000);
    }

    expect(options.onUnauthorised).toHaveBeenCalledTimes(1);
    expect(streams).toHaveLength(4);

    for (let round = 0; round < 3; round++) {
      streams.at(-1)?.fail(apiErrorFor(401, null));
      await settle(30_000);
    }

    expect(options.onUnauthorised).toHaveBeenCalledTimes(2);
  });

  it("stops when the session ends on repeated 401s", async () => {
    const { live, streams } = setup({
      onUnauthorised: () => {
        live.stop();
      },
    });

    live.start();
    live.watch(["PLAT"]);
    await settle(250);

    for (let round = 0; round < 3; round++) {
      streams.at(-1)?.fail(apiErrorFor(401, null));
      await settle(30_000);
    }

    expect(live.getStatus()).toBe("off");
    expect(streams).toHaveLength(3);
  });

  it("reports waiting for access", async () => {
    const { live, streams, options } = setup();

    live.start();
    live.watch(["PLAT"]);
    await settle(250);
    streams[0]?.fail(
      apiErrorFor(403, {
        type: "urn:subspace:problem:initiative-access-required",
        title: "Forbidden",
        status: 403,
        detail: "Wait.",
      }),
    );
    await settle();

    expect(options.onAccessRequired).toHaveBeenCalledTimes(1);
  });

  it("covers at most 64 projects", async () => {
    const { live, streams } = setup();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    live.start();
    live.watch(
      Array.from(
        { length: 70 },
        (_, index) => `P${String(index).padStart(2, "0")}`,
      ),
    );
    await settle(250);

    expect(streams[0]?.request.projectKeys).toHaveLength(64);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("covers a page of one project before what follows too many", async () => {
    const { live, streams } = setup();
    vi.spyOn(console, "warn").mockImplementation(() => {});

    live.start();
    live.watch(Array.from({ length: 70 }, (_, index) => `A${String(index)}`));
    live.watch(["PLAT"]);
    await settle(250);

    expect(streams[0]?.request.projectKeys).toHaveLength(64);
    expect(streams[0]?.request.projectKeys).toContain("PLAT");
  });

  it("closes when the last holder lets go", async () => {
    const { live, streams } = setup();
    const release = live.start();

    live.watch(["PLAT"]);
    await settle(250);
    release();

    expect(live.getStatus()).toBe("off");
    expect(streams[0]?.request.signal.aborted).toBe(true);
  });
});
