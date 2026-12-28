import { describe, expect, it } from "vitest";

import { chatLine } from "@/test/chat-line.ts";

import { readThreadRoots, readThreads } from "./threads.ts";

const root = chatLine({ id: "root" });
const reply = chatLine({ id: "reply", replyTo: "root" });
const answer = chatLine({ id: "answer", replyTo: "reply" });

describe("readThreads", () => {
  it("puts a reply to a reply in the thread of the first message", () => {
    expect(readThreads([root, reply, answer])).toStrictEqual(
      new Map([["root", [reply, answer]]]),
    );
  });

  it("names a thread by its first message when that is not held", () => {
    expect(readThreads([reply, answer])).toStrictEqual(
      new Map([["root", [reply, answer]]]),
    );
  });

  it("finds one thread whichever reply comes first", () => {
    expect(readThreads([answer, root, reply])).toStrictEqual(
      new Map([["root", [answer, reply]]]),
    );
  });

  it("leaves messages that answer each other, or themselves, out", () => {
    expect(
      readThreads([
        chatLine({ id: "a", replyTo: "b" }),
        chatLine({ id: "b", replyTo: "a" }),
        chatLine({ id: "c", replyTo: "a" }),
        chatLine({ id: "d", replyTo: "d" }),
      ]),
    ).toStrictEqual(new Map());
  });

  it("follows a long chain of answers", () => {
    const lines = Array.from({ length: 10_000 }, (_, index) =>
      chatLine({ id: `${index}`, replyTo: `${index - 1}` }),
    );

    expect(readThreads(lines).get("-1")).toHaveLength(10_000);
  });
});

describe("readThreadRoots", () => {
  it("tells the thread of each reply, and of nothing else", () => {
    expect(readThreadRoots([root, reply, answer])).toStrictEqual(
      new Map([
        [reply, "root"],
        [answer, "root"],
      ]),
    );
  });
});
