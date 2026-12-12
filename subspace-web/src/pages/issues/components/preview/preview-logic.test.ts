import { describe, expect, it } from "vitest";

import { plainExcerpt } from "./excerpt.ts";
import { placePreview } from "./preview-position.ts";

const viewport = { width: 1440, height: 900 };
const card = { width: 460, height: 300 };

describe("the preview's place", () => {
  it("sits to the right of its card when it fits", () => {
    expect(
      placePreview(
        { top: 200, bottom: 300, left: 100, right: 300 },
        card,
        viewport,
      ),
    ).toStrictEqual({ top: 200, left: 308, side: "right", maxHeight: null });
  });

  it("flips to the card's left at the right edge", () => {
    expect(
      placePreview(
        { top: 200, bottom: 300, left: 1100, right: 1300 },
        card,
        viewport,
      ),
    ).toStrictEqual({ top: 200, left: 632, side: "left", maxHeight: null });
  });

  it("goes below a card with no room on either side", () => {
    expect(
      placePreview({ top: 100, bottom: 200, left: 20, right: 360 }, card, {
        width: 700,
        height: 900,
      }),
    ).toStrictEqual({ top: 208, left: 20, side: "below", maxHeight: null });
  });

  it("goes above when below does not fit, and stays inside the viewport", () => {
    expect(
      placePreview({ top: 700, bottom: 800, left: 20, right: 360 }, card, {
        width: 700,
        height: 900,
      }),
    ).toStrictEqual({ top: 392, left: 20, side: "above", maxHeight: null });

    expect(
      placePreview(
        { top: 800, bottom: 880, left: 100, right: 300 },
        card,
        viewport,
      ).top,
    ).toBe(592);
  });
});

describe("the preview's place in a short window", () => {
  const short = { width: 700, height: 400 };

  it("takes the larger room below, never covering its card", () => {
    expect(
      placePreview(
        { top: 150, bottom: 190, left: 20, right: 680 },
        card,
        short,
      ),
    ).toStrictEqual({ top: 198, left: 20, side: "below", maxHeight: 194 });
  });

  it("takes the larger room above, ending 8px above its card", () => {
    expect(
      placePreview(
        { top: 230, bottom: 270, left: 20, right: 680 },
        card,
        short,
      ),
    ).toStrictEqual({ top: 8, left: 20, side: "above", maxHeight: 214 });
  });
});

describe("the description excerpt", () => {
  it("reads Markdown as plain text", () => {
    expect(
      plainExcerpt(
        "## Why\n\nLists read **their rows** again. See the [note](https://example.com).\n\n- one\n- two\n\n```ts\ncode()\n```\n![shot](a.png)",
      ),
    ).toBe("Why Lists read their rows again. See the note. one two");
  });

  it("keeps underscores inside words", () => {
    expect(
      plainExcerpt("Rename `user_id` to _member_id_ and **keep** snake_case."),
    ).toBe("Rename user_id to member_id and keep snake_case.");
  });

  it("drops emphasis marks inside a word", () => {
    expect(plainExcerpt("Ask for a re**run** of the ~~old~~ suite.")).toBe(
      "Ask for a rerun of the old suite.",
    );
  });

  it("ends a long text at a word", () => {
    const text = plainExcerpt("word ".repeat(100), 30);

    expect(text).toBe("word word word word word word…");
    expect(text.length).toBeLessThanOrEqual(31);
  });

  it("is empty when nothing is left", () => {
    expect(plainExcerpt("![only](a.png)\n\n")).toBe("");
  });
});
