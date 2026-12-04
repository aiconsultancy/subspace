import { describe, expect, it } from "vitest";

import { findColourLiterals } from "./colours.ts";

function messages(path: string, text: string) {
  return findColourLiterals(path, text).map((finding) => finding.message);
}

describe("findColourLiterals", () => {
  it("reports hex and colour-function literals", () => {
    expect(
      messages("src/a.tsx", 'const a = "#1a2b3c"; const b = "rgb(0 0 0)";'),
    ).toHaveLength(2);
    expect(
      messages("src/a.css", ".a { color: oklch(0.5 0.1 20); }"),
    ).toHaveLength(1);
  });

  it("reports Tailwind palette classes, with variants and opacity", () => {
    expect(
      messages(
        "src/a.tsx",
        '<div className="bg-zinc-800 hover:text-red-500/50 border-white" />',
      ),
    ).toHaveLength(3);
  });

  it("reports named colours in CSS declarations", () => {
    expect(messages("src/a.css", ".a { color: white; }")).toStrictEqual([
      'named colour "white" in color; use a theme token',
    ]);
  });

  it("accepts semantic tokens, variables and anchors", () => {
    expect(
      messages(
        "src/a.tsx",
        '<a href="#main" className="bg-pane text-muted-foreground border-hair ring-ring/50 text-tone-red" />',
      ),
    ).toStrictEqual([]);
    expect(
      messages("src/a.css", ".a { color: var(--foreground); --x: red; }"),
    ).toStrictEqual([]);
  });

  it("gives the line of each finding", () => {
    expect(
      findColourLiterals("src/a.ts", 'const a = 1;\nconst b = "#fff";'),
    ).toStrictEqual([
      {
        file: "src/a.ts",
        line: 2,
        message:
          'colour literal "#fff"; use a theme token from src/styles/theme.css',
      },
    ]);
  });
});
