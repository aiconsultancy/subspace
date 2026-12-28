import { describe, expect, it } from "vitest";

import { people, personOf } from "@/mocks/fixtures/people.ts";
import { compileRefPattern } from "@/lib/refs/ref-pattern.ts";
import { renderPlacedMarkdown } from "@/lib/markdown/render-markdown.ts";

import { placeThreads } from "./placed-threads.ts";

import type { DocumentComment } from "@/integrations/documents/comments.ts";
import type { PlacedThread } from "./placed-threads.ts";

const content = "First **bold** words.\r\n\r\nLast words here.";

const { positions } = renderPlacedMarkdown(content, {
  refPattern: compileRefPattern([]),
});

function comment(id: string, changes: Partial<DocumentComment> = {}) {
  return {
    id,
    documentId: "document",
    parentCommentId: null,
    passage: null,
    body: id,
    version: 1,
    actualAuthor: personOf(people.ada),
    createdAt: "2026-12-01T09:00:00Z",
    editedAt: null,
    deletedAt: null,
    resolved: false,
    resolvedBy: null,
    resolvedAt: null,
    hasReplies: false,
    replyCount: 0,
    mentions: [],
    ...changes,
  } satisfies DocumentComment;
}

const on = (quote: string, before = "", after = "") => ({
  passage: { revisionNumber: 1, quote, before, after },
});

const thread = (
  root: DocumentComment,
  replies: readonly DocumentComment[] = [],
) => ({ root, replies, more: false });

/** The rendered text under a mark. */
const marked = (mark: PlacedThread["mark"]) =>
  mark && positions.text.slice(mark.start, mark.end);

const deletedAt = "2026-12-02T09:00:00Z";

describe("placeThreads", () => {
  it("follows the text, then come the passages that are gone, and the whole document", () => {
    const placed = placeThreads(
      [
        thread(comment("whole")),
        thread(comment("gone", on("not there"))),
        thread(comment("last", on("Last"))),
        thread(comment("first", on("**bold** words"))),
        thread(comment("later on last", on("Last words"))),
      ],
      content,
      positions,
    );

    expect(
      placed.map(({ root, words, gone, mark }) => [
        root.id,
        words,
        gone,
        marked(mark),
      ]),
    ).toStrictEqual([
      ["first", "bold words", false, "bold words"],
      ["last", "Last", false, "Last"],
      ["later on last", "Last words", false, "Last words"],
      ["gone", "not there", true, null],
      ["whole", null, false, null],
    ]);
  });

  it.each([
    ["is resolved", { resolved: true }, [], false],
    ["was deleted", { deletedAt }, [], false],
    ["was deleted and answered", { deletedAt }, [comment("reply")], true],
    [
      "was deleted with its replies",
      { deletedAt },
      [comment("reply", { deletedAt })],
      false,
    ],
  ])(
    "marks a thread that %s only while there is something open to read",
    (_, changes, replies, open) => {
      const [placed] = placeThreads(
        [thread(comment("root", { ...on("Last"), ...changes }), replies)],
        content,
        positions,
      );

      expect(placed?.gone).toBe(false);
      expect(placed?.mark !== null).toBe(open);
    },
  );

  it("takes a passage as gone when the text on screen does not show it", () => {
    const linked = "Read [the guide](https://example.com/runbook) first.";

    const threads = [
      thread(comment("in an address", on("runbook"))),
      thread(comment("in the text", on("guide"))),
    ];

    const goneFrom = (shown: typeof positions | null) =>
      placeThreads(threads, linked, shown).map(({ root, gone }) => [
        root.id,
        gone,
      ]);

    expect(goneFrom(renderPlacedMarkdown(linked).positions)).toStrictEqual([
      ["in the text", false],
      ["in an address", true],
    ]);
    // Only the text on screen can tell.
    expect(goneFrom(null)).toStrictEqual([
      ["in the text", false],
      ["in an address", false],
    ]);
  });

  it("marks the words on screen, and not the same ones in an address before them", () => {
    const linked = "See [setup](/Runbook), then open the Runbook.";
    const shown = renderPlacedMarkdown(linked).positions;

    // All there was when it was quoted, so nothing stands around it.
    const [placed] = placeThreads(
      [thread(comment("quoted", on("Runbook")))],
      linked,
      shown,
    );

    expect(placed?.gone).toBe(false);
    expect(placed?.mark).toStrictEqual({
      start: shown.text.indexOf("Runbook"),
      end: shown.text.indexOf("Runbook") + "Runbook".length,
    });
  });

  it("marks nothing where another text is on the screen, and still knows what is gone", () => {
    const placed = placeThreads(
      [
        thread(comment("gone", on("not there"))),
        thread(comment("last", on("Last"))),
      ],
      content,
      null,
    );

    expect(
      placed.map(({ root, gone, mark }) => [root.id, gone, mark]),
    ).toStrictEqual([
      ["last", false, null],
      ["gone", true, null],
    ]);
  });
});
