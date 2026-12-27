import { describe, expect, it } from "vitest";

import { createTestServices, signInAs } from "@/test/services.ts";

import { mostSeen, readRecordFor, readRecordKey } from "./read-record.ts";

import type { ChatLine } from "@/lib/irc/model.ts";

const fleet = "example-fleet";
const channel = "#example-starbase";

const line = (id: string | null, time: number, own = false): ChatLine => ({
  id,
  time,
  own,
  replyTo: null,
  progress: null,
  result: null,
  kind: "message",
  from: "rui",
  account: "rui",
  text: "Good morning",
  mention: false,
  addressed: false,
});

/** The record of a page that has just opened. */
const openRecord = () => readRecordFor(createTestServices());

describe("the record of what was seen", () => {
  it("starts a channel once, and says nothing of it before", () => {
    const record = openRecord();

    expect(record.get(fleet, channel)).toBeUndefined();
    record.see(fleet, channel, [line("early", 5)]);
    expect(record.get(fleet, channel)).toBeUndefined();
    record.start(fleet, channel, 10);
    record.start(fleet, channel, 99);
    expect(record.get(fleet, channel)).toStrictEqual({
      since: 10,
      seen: new Map(),
    });
  });

  it("keeps what was seen since then, for each fleet and channel", () => {
    const record = openRecord();

    record.start(fleet, channel, 10);
    record.start("training-fleet", channel, 10);
    record.see(fleet, "#Example-Starbase", [
      line("old", 10),
      line("new", 11),
      line("mine", 12, true),
      line(null, 13),
    ]);
    expect(record.get(fleet, channel)?.seen).toStrictEqual(
      new Map([["new", 11]]),
    );
    expect(record.get("training-fleet", channel)?.seen.size).toBe(0);
  });

  it("tells who listens only when something changed", () => {
    const record = openRecord();
    let told = 0;

    record.start(fleet, channel, 0);
    record.subscribe(() => {
      told += 1;
    });
    record.see(fleet, channel, [line("one", 1)]);
    record.see(fleet, channel, [line("one", 1)]);
    record.see(fleet, channel, []);
    expect(told).toBe(1);
  });

  it("is there again after a reload, and in another tab", () => {
    const [here, there] = [openRecord(), openRecord()];

    here.start(fleet, channel, 0);
    here.see(fleet, channel, [line("one", 1)]);
    globalThis.dispatchEvent(
      new StorageEvent("storage", { key: readRecordKey }),
    );

    const expected = { since: 0, seen: new Map([["one", 1]]) };

    expect(there.get(fleet, channel)).toStrictEqual(expected);
    expect(openRecord().get(fleet, channel)).toStrictEqual(expected);
  });

  it.each(["not JSON", "[]", '{"a": 1, "b": {"since": "x", "seen": {}}}'])(
    "starts empty when what is stored is %s",
    (stored) => {
      globalThis.localStorage.setItem(readRecordKey, stored);
      expect(openRecord().get(fleet, channel)).toBeUndefined();
    },
  );

  it("stays bounded: beyond the newest messages, everything counts as read", () => {
    const record = openRecord();

    record.start(fleet, channel, 0);
    record.see(
      fleet,
      channel,
      Array.from({ length: mostSeen + 2 }, (_, index) =>
        line(`message-${index + 1}`, index + 1),
      ),
    );

    const read = record.get(fleet, channel);

    expect(read?.since).toBe(2);
    expect(read?.seen.size).toBe(mostSeen);
    expect(read?.seen.has("message-3")).toBe(true);
  });

  it("is forgotten when the session ends", async () => {
    const services = createTestServices();
    await signInAs(services);
    const record = readRecordFor(services);

    record.start(fleet, channel, 0);
    record.see(fleet, channel, [line("one", 1)]);
    await services.auth.signOut();

    expect(record.get(fleet, channel)).toBeUndefined();
    expect(globalThis.localStorage.getItem(readRecordKey)).toBeNull();
  });
});
