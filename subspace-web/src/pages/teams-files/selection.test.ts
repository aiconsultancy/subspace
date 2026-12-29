import { describe, expect, it } from "vitest";

import { checkSelection } from "./selection.ts";

describe("Teams project file limits", () => {
  it("takes exactly ten million bytes and uses the extension's media type", () => {
    const file = new File([new Uint8Array(10_000_000)], "notes.md", {
      type: "text/plain",
    });

    expect(checkSelection(file)).toMatchObject({
      accepted: true,
      type: "text/markdown",
    });
  });

  it("rejects a file one byte over the project attachment limit", () => {
    const file = new File([new Uint8Array(10_000_001)], "notes.md");

    expect(checkSelection(file)).toMatchObject({
      accepted: false,
      refusal: "Choose a file up to 10 MB (10,000,000 bytes).",
    });
  });
});
