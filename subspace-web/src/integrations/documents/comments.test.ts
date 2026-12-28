import { describe, expect, it } from "vitest";

import { comment, thread } from "@/test/document-threads.ts";

import { withComment } from "./comments.ts";

import type { DocumentComment } from "./comments.ts";

const reply = (id: string, changes: Partial<DocumentComment> = {}) =>
  comment(id, { parentCommentId: "first", ...changes });

const threads = [
  thread(comment("first"), [reply("one"), reply("two")]),
  thread(comment("second")),
];

/** What the threads say after a comment was saved, thread by thread. */
const saying = (saved: DocumentComment) =>
  withComment({ threads, more: true }, saved).threads.map(
    ({ root, replies }) => [root.body, ...replies.map(({ body }) => body)],
  );

describe("withComment", () => {
  it.each([
    [
      "a new comment at the end",
      comment("third"),
      [["first", "one", "two"], ["second"], ["third"]],
    ],
    [
      "a changed comment in its place, with its replies",
      comment("first", { body: "changed" }),
      [["changed", "one", "two"], ["second"]],
    ],
    [
      "a new reply at the end of its thread",
      reply("three"),
      [["first", "one", "two", "three"], ["second"]],
    ],
    [
      "a changed reply in its place",
      reply("one", { body: "changed" }),
      [["first", "changed", "two"], ["second"]],
    ],
  ])("puts %s", (_name, saved, expected) => {
    expect(saying(saved)).toStrictEqual(expected);
  });

  it.each([
    ["comment", comment("second", { version: 3, body: "later" })],
    ["reply", reply("one", { version: 3, body: "later" })],
  ])("keeps a later version of the %s", (_name, later) => {
    const data = withComment({ threads, more: false }, later);
    const late = { ...later, version: 2, body: "late" };

    expect(withComment(data, late)).toBe(data);
  });

  it("still says that there are more", () => {
    expect(withComment({ threads, more: true }, reply("three")).more).toBe(
      true,
    );
  });
});
