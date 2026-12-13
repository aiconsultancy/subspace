import { describe, expect, it } from "vitest";

import { canRenderMermaid, isBareMermaid } from "./mermaid-source.ts";

describe("Mermaid source", () => {
  it.each([
    ["a graph", "graph LR\n  A --> B"],
    ["a comment above a graph", "%% draft\nflowchart TD\n  A --> B"],
    ["a sequence", "sequenceDiagram\n  App->>Worker: Plan"],
  ])("recognises %s in Markdown file previews", (_example, source) => {
    expect(isBareMermaid(source)).toBe(true);
  });

  it.each([
    "Build plan\n\nflowchart LR\n  A --> B",
    "flowchart LR\n  A --> B\n\n# Notes",
    "graph LR\n  A --> B\n\n- Add more nodes",
    "graph LR\n  A --> B\n\n```json\n{}\n```",
  ])("keeps mixed Markdown as Markdown", (source) => {
    expect(isBareMermaid(source)).toBe(false);
  });

  it.each([
    "  ---\nconfig: {}\n---\nflowchart LR\n  A --> B",
    "flowchart LR\n%%  {init: {}}%%\n  A --> B",
    "graph LR\n".padEnd(50_002, "x"),
  ])("reserves configuration and bounds input", (source) => {
    expect(canRenderMermaid(source)).toBe(false);
  });
});
