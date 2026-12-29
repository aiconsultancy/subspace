import { describe, expect, it } from "vitest";

import { diffLines } from "./diff-lines.ts";

describe("diffLines", () => {
  it("tracks the old and new sides and distinguishes file names from edits to lines beginning with signs", () => {
    const patch = [
      "--- a/test",
      "+++ b/test",
      "@@ -8,2 +11,3 @@",
      " stable",
      "--- remove",
      "+++ add",
      "+",
      "\\ No newline at end of file",
      "--- a/other",
      "+++ b/other",
      "@@ -123 +20 @@",
      "-old",
      "+new",
    ].join("\n");

    expect(
      diffLines(patch, 20)?.map(({ kind, number }) => [kind, number]),
    ).toStrictEqual([
      ["meta", undefined],
      ["meta", undefined],
      ["hunk", undefined],
      ["context", 11],
      ["removed", 9],
      ["added", 12],
      ["added", 13],
      ["meta", undefined],
      ["meta", undefined],
      ["meta", undefined],
      ["hunk", undefined],
      ["removed", 123],
      ["added", 20],
    ]);
  });

  it("keeps all text and offsets in a long patch with multiple files", () => {
    const source = Array.from(
      { length: 50 },
      (_, index) =>
        `diff --git a/file${String(index)} b/file${String(index)}\n@@ -0,0 +1,14 @@\n${`+${"b".repeat(150)}\n`.repeat(14)}`,
    ).join("");

    const rows = diffLines(source, 800);
    expect(rows).toHaveLength(800);
    expect(rows?.filter(({ kind }) => kind === "file")).toHaveLength(50);
    expect(rows?.map(({ text }) => text).join("")).toBe(source);
    expect(
      rows?.every(({ text, start }) => source.startsWith(text, start)),
    ).toBe(true);
  });

  it("counts bare blank context lines on both sides only within a hunk", () => {
    const patch = "\n@@ -12,2 +30,2 @@\n\n-old\n+new\n\n";
    expect(diffLines(patch, 6)?.map(({ number }) => number)).toStrictEqual([
      undefined,
      undefined,
      30,
      13,
      31,
      undefined,
    ]);
  });
});
