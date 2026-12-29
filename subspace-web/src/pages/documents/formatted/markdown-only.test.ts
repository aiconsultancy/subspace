import { describe, expect, it } from "vitest";

import { markdownOnlyReason } from "./markdown-only.ts";

describe("Markdown-only editing", () => {
  it.each([
    ["[see][a]\n\n[a]: https://example.test", "reference definitions"],
    ["> [unused]:\n>   /example", "reference definitions"],
    ["1. [ ] Next", "task lists"],
    ["- Parent\n  - [X] Done", "task lists"],
    ["<em>source</em>", "raw HTML"],
    ["<div>Notes</div>", "raw HTML"],
    ["~~old~~", "strikethrough"],
  ])("recognises %s", (source, reason) => {
    expect(markdownOnlyReason(source)).toBe(reason);
  });

  it.each([
    "- [open](https://example.test)",
    "~~~md\n[doc]: /example\n- [ ] Example\n~~~",
    "See `<em>source</em>`",
    "|x|y|\n|---|---|\n|1|2|",
  ])("allows %s", (source) => {
    expect(markdownOnlyReason(source)).toBeNull();
  });
});
