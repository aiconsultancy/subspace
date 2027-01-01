import {
  CancelledError,
  focusManager,
  QueryClient,
  QueryObserver,
} from "@tanstack/react-query";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";

import { burstMs, dropRefreshes, readLatest, refreshReads } from "./refresh.ts";

const queryKey = ["issues", "PLAT-1"];

/** The server's rows, and a read of them on screen that the test ends itself. */
function openRead(cached?: string) {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: 30_000, retry: false } },
  });

  const answers: (() => void)[] = [];
  const server = { rows: "first" };

  const observer = new QueryObserver(client, {
    queryKey,
    queryFn: async () => {
      const { promise, resolve } = Promise.withResolvers<string>();
      const { rows } = server;

      answers.push(() => {
        resolve(rows);
      });

      return promise;
    },
  });

  if (cached !== undefined) client.setQueryData(queryKey, cached);

  const visit = () => observer.subscribe(() => {});

  return {
    client,
    server,
    visit,
    leave: visit(),
    reads: () => answers.length,
    /** Ends the newest read with what the server had when it began. */
    answer: async () => {
      answers.at(-1)?.();
      await vi.advanceTimersByTimeAsync(0);
    },
    change: (rows: string, filters = { queryKey }) => {
      server.rows = rows;
      refreshReads(client, filters);
    },
    state: () => client.getQueryState(queryKey),
  };
}

const wait = async (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe("refreshReads", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads at once, and once more for all that changes within a second", async () => {
    const read = openRead("cached");

    for (let change = 1; change <= 10; change += 1) {
      read.change(`change ${String(change)}`);
      await wait(burstMs / 20);
      await read.answer();
      expect(read.reads()).toBe(1);
    }

    await wait(burstMs / 2);
    await read.answer();
    await wait(burstMs * 5);
    expect(read.reads()).toBe(2);
    expect(read.state()).toMatchObject({
      data: "change 10",
      isInvalidated: false,
    });
  });

  it.each([
    { what: "marks a query old", live: false, hidden: 0 },
    { what: "reads a count", live: true, hidden: 1 },
  ])("only $what while the tab is hidden", async ({ live, hidden }) => {
    const read = openRead("cached");

    read.client.getQueryCache().find({ queryKey })?.setOptions({
      meta: { live },
    });
    focusManager.setFocused(false);
    onTestFinished(() => {
      focusManager.setFocused(undefined);
    });
    read.change("new");
    await wait(burstMs * 5);

    expect(read.reads()).toBe(hidden);
    expect(read.state()?.isInvalidated).toBe(true);
  });

  it("reads once for events and filters that match the same query together", async () => {
    const read = openRead("cached");

    read.change("new", { queryKey: ["issues"] });
    read.change("new");
    refreshReads(read.client, { queryKey, exact: true });
    await wait(0);
    await read.answer();
    await wait(burstMs * 5);

    expect(read.reads()).toBe(1);
    expect(read.state()?.data).toBe("new");
  });

  it("follows a first read that events overtook with exactly one more", async () => {
    const read = openRead();

    for (let change = 1; change <= 3; change += 1) {
      read.change(`change ${String(change)}`);
      await wait(burstMs);
    }

    expect(read.reads()).toBe(1);
    await read.answer();
    expect(read.state()?.data).toBe("first");
    await read.answer();
    await wait(burstMs * 5);

    expect(read.reads()).toBe(2);
    expect(read.state()).toMatchObject({
      data: "change 3",
      isInvalidated: false,
    });
  });

  it("lets a slow read finish while changes keep coming", async () => {
    const read = openRead("cached");

    for (let change = 1; change <= 5; change += 1) {
      read.change(`change ${String(change)}`);
      await wait(burstMs);
    }

    expect(read.reads()).toBe(1);
    await read.answer();
    expect(read.state()?.data).toBe("change 1");
    await read.answer();
    await wait(burstMs * 5);

    expect(read.reads()).toBe(2);
    expect(read.state()?.data).toBe("change 5");
  });

  it("gives who keeps an answer the one from after the change, also of a read on screen", async () => {
    const read = openRead("cached");

    read.change("change 1");
    await wait(0);
    const kept = readLatest(read.client, { queryKey });

    read.change("change 2");
    await read.answer();
    await read.answer();
    await expect(kept).resolves.toBe("change 2");
  });

  it("gives who keeps an answer a new one, also when the cache has it", async () => {
    const read = openRead("cached");

    read.server.rows = "new";
    const kept = readLatest(read.client, { queryKey });

    await read.answer();
    await expect(kept).resolves.toBe("new");
  });

  it("gives who keeps an answer the third when the changes do not stop", async () => {
    const read = openRead();
    const kept = readLatest(read.client, { queryKey });

    for (let change = 1; change <= 3; change += 1) {
      read.change(`change ${String(change)}`);
      await read.answer();
    }

    await expect(kept).resolves.toBe("change 2");
  });

  it.each([
    { read: "changed", changed: queryKey },
    { read: "quiet", changed: ["other"] },
  ])(
    "gives who waits for a $read read no answer of the next session",
    async ({ changed }) => {
      const read = openRead();
      const kept = Promise.allSettled([readLatest(read.client, { queryKey })]);

      read.change("change 1", { queryKey: changed });
      // The open page reads it again at once, as the next person.
      dropRefreshes(read.client);
      void read.client.resetQueries({ queryKey });
      await wait(0);
      await read.answer();

      await expect(kept).resolves.toStrictEqual([
        { status: "rejected", reason: expect.any(CancelledError) },
      ]);
      expect(read.reads()).toBe(2);
    },
  );

  it("marks what nothing shows stale, also when an older read ends later", async () => {
    const read = openRead("cached");

    read.change("change 1");
    await wait(0);
    read.change("change 2");
    read.leave();
    await wait(burstMs);
    await read.answer();
    await wait(burstMs * 5);

    expect(read.reads()).toBe(1);
    expect(read.state()).toMatchObject({
      data: "change 1",
      isInvalidated: true,
      fetchStatus: "idle",
    });
  });

  it("only marks what is idle and not shown, so that its next visit reads it once", async () => {
    const read = openRead("cached");

    read.leave();
    read.change("change 1");
    expect(read.state()).toMatchObject({
      isInvalidated: true,
      fetchStatus: "idle",
    });
    read.visit();
    await read.answer();
    await wait(burstMs * 5);

    expect(read.reads()).toBe(1);
    expect(read.state()?.data).toBe("change 1");
  });

  it("reads nothing more for a change from before a reset, and leaves no timer", async () => {
    const read = openRead("cached");
    const timers = vi.getTimerCount();

    read.change("change 1");
    await wait(0);
    await read.answer();
    read.change("change 2");
    expect(vi.getTimerCount()).toBeGreaterThan(timers);
    dropRefreshes(read.client);
    expect(vi.getTimerCount()).toBe(timers);
    await wait(burstMs * 5);
    expect(read.reads()).toBe(1);

    read.change("change 3");
    await wait(0);
    expect(read.reads()).toBe(2);
  });
});
