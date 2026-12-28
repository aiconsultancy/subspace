import { describe, expect, it } from "vitest";

import { chatLine } from "@/test/chat-line.ts";
import { createTestServices, signInAs } from "@/test/services.ts";

import { mostSeen, readRecordFor, readRecordKey } from "./read-record.ts";

const place = (fleet: string, name = "#example-starbase") => ({
  fleet: { id: fleet },
  channel: { name },
});

const starbase = place("example-fleet");

const line = (id: string | null, time: number, own = false) =>
  chatLine({ id, time, own, from: "rui" });

/** The record of a person on a page that has just opened. */
const openRecord = (person = "ada") =>
  readRecordFor(createTestServices(), person);

describe("the record of what was seen", () => {
  it("starts a channel once, and says nothing of it before", () => {
    const record = openRecord();

    expect(record.get(starbase)).toBeUndefined();
    record.see([{ ...starbase, lines: [line("early", 5)] }]);
    expect(record.get(starbase)).toBeUndefined();
    record.start([{ ...starbase, since: 10 }]);
    record.start([{ ...starbase, since: 99 }]);
    expect(record.get(starbase)).toStrictEqual({ since: 10, seen: new Map() });
  });

  it("keeps what was seen since then, for each fleet and channel", () => {
    const record = openRecord();
    const other = place("training-fleet");

    record.start([
      { ...starbase, since: 10 },
      { ...other, since: 10 },
    ]);
    record.see([
      {
        ...place("example-fleet", "#Example-Starbase"),
        lines: [
          line("old", 10),
          line("new", 11),
          line("mine", 12, true),
          line(null, 13),
        ],
      },
    ]);
    expect(record.get(starbase)?.seen).toStrictEqual(new Map([["new", 11]]));
    expect(record.get(other)?.seen.size).toBe(0);
  });

  it("changes once for all that was seen together, and not for what it has", () => {
    const record = openRecord();
    const other = place("training-fleet");
    let told = 0;

    record.start([
      { ...starbase, since: 0 },
      { ...other, since: 0 },
    ]);
    record.channels.subscribe(() => {
      told += 1;
    });

    const seen = [
      { ...starbase, lines: [line("one", 1)] },
      { ...other, lines: [line("two", 2)] },
      { ...starbase, lines: [line("three", 3)] },
    ];

    record.see(seen);
    record.see(seen);
    record.see([{ ...starbase, lines: [] }]);
    expect(told).toBe(1);
    expect(record.get(starbase)?.seen.size).toBe(2);
    expect(record.get(other)?.seen.size).toBe(1);
  });

  it("is there again after a reload, and in another tab", () => {
    const [here, there] = [openRecord(), openRecord()];

    here.start([{ ...starbase, since: 0 }]);
    here.see([{ ...starbase, lines: [line("one", 1)] }]);
    globalThis.dispatchEvent(
      new StorageEvent("storage", { key: readRecordKey("ada") }),
    );

    const expected = { since: 0, seen: new Map([["one", 1]]) };

    expect(there.get(starbase)).toStrictEqual(expected);
    expect(openRecord().get(starbase)).toStrictEqual(expected);
  });

  it("is another one for each person who uses the browser", async () => {
    const services = createTestServices();
    await signInAs(services);
    const [ada, tavi] = [readRecordFor(services, "ada"), openRecord("tavi")];

    ada.start([{ ...starbase, since: 10 }]);
    tavi.start([{ ...starbase, since: 20 }]);
    expect(ada.get(starbase)?.since).toBe(10);
    await services.auth.signOut();

    expect(openRecord("ada").get(starbase)).toBeUndefined();
    expect(openRecord("tavi").get(starbase)?.since).toBe(20);
  });

  it.each(["not JSON", "[]", '{"a": 1, "b": {"since": "x", "seen": {}}}'])(
    "starts empty when what is stored is %s",
    (stored) => {
      globalThis.localStorage.setItem(readRecordKey("ada"), stored);
      expect(openRecord().channels.get().size).toBe(0);
    },
  );

  it("stays bounded: beyond the newest messages, everything counts as read", () => {
    const record = openRecord();

    record.start([{ ...starbase, since: 0 }]);
    record.see([
      {
        ...starbase,
        lines: Array.from({ length: mostSeen + 2 }, (_, index) =>
          line(`message-${index + 1}`, index + 1),
        ),
      },
    ]);

    const read = record.get(starbase);

    expect(read?.since).toBe(2);
    expect(read?.seen.size).toBe(mostSeen);
    expect(read?.seen.has("message-3")).toBe(true);
  });

  it("is forgotten when the session ends", async () => {
    const services = createTestServices();
    await signInAs(services);
    const record = readRecordFor(services, "ada");

    record.start([{ ...starbase, since: 0 }]);
    record.see([{ ...starbase, lines: [line("one", 1)] }]);
    await services.auth.signOut();

    expect(record.get(starbase)).toBeUndefined();
    expect(globalThis.localStorage.getItem(readRecordKey("ada"))).toBeNull();
  });
});
