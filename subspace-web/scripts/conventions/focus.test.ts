import { describe, expect, it } from "vitest";

import { findFocusOutlineGaps, missesSolidOutline } from "./focus.ts";

describe("missesSolidOutline", () => {
  it("flags a hidden outline sized on focus without a style", () => {
    expect(missesSolidOutline("outline-none focus-visible:outline-2")).toBe(
      true,
    );
    expect(missesSolidOutline("outline-hidden focus-visible:outline")).toBe(
      true,
    );
  });

  it("accepts the list once the solid style is set", () => {
    expect(
      missesSolidOutline(
        "outline-none focus-visible:outline-2 focus-visible:outline-solid",
      ),
    ).toBe(false);
  });

  it("ignores lists that do not hide the outline or size it on focus", () => {
    expect(missesSolidOutline("focus-visible:outline-2")).toBe(false);
    expect(missesSolidOutline("outline-none focus-visible:ring-2")).toBe(false);
  });
});

describe("findFocusOutlineGaps", () => {
  it("checks each string literal and gives its line", () => {
    const source = [
      'const ok = "outline-none focus-visible:outline-2 focus-visible:outline-solid";',
      "const bad = `outline-hidden focus-visible:outline-2`;",
    ].join("\n");

    expect(findFocusOutlineGaps("src/a.tsx", source)).toStrictEqual([
      {
        file: "src/a.tsx",
        line: 2,
        message:
          "outline-none/outline-hidden with focus-visible:outline-N needs focus-visible:outline-solid",
      },
    ]);
  });
});
