import { describe, expect, it } from "vitest";

import { SseParser } from "./sse-parser.ts";

import type { SseEvent } from "./sse-parser.ts";

function parse(chunks: readonly string[]) {
  const events: SseEvent[] = [];
  const parser = new SseParser((event) => events.push(event));

  for (const chunk of chunks) parser.push(chunk);

  return events;
}

describe("SseParser", () => {
  it("dispatches named events and skips keepalives", () => {
    expect(
      parse([
        'event: ready\ndata: null\n\n: keepalive\n\nevent: issueChanged\ndata: {"a":1}\n\n',
      ]),
    ).toStrictEqual([
      { event: "ready", data: "null", id: null },
      { event: "issueChanged", data: '{"a":1}', id: null },
    ]);
  });

  it("joins events split across chunks and line endings", () => {
    expect(
      parse(["eve", "nt: accessChanged\r", "\ndata: null\r\n\r", "\n"]),
    ).toStrictEqual([{ event: "accessChanged", data: "null", id: null }]);
  });

  it("passes on an ID without an event, once", () => {
    expect(
      parse([
        "event: ready\ndata: null\nid: 1\n\nid: 2\n\n: keepalive\n\nid:\n\n",
      ]),
    ).toStrictEqual([
      { event: "ready", data: "null", id: "1" },
      { event: "message", data: "", id: "2" },
      { event: "message", data: "", id: "" },
    ]);
  });

  it("joins multi-line data and defaults the event name", () => {
    expect(parse(["data: one\ndata: two\nid: 7\n\n"])).toStrictEqual([
      { event: "message", data: "one\ntwo", id: "7" },
    ]);
  });
});
