import { describe, expect, it } from "vitest";

import { isStopSignal, reactionText } from "./reaction-text.ts";

describe("reactionText", () => {
  it("drops what people cannot see", () => {
    expect(reactionText("\u200B 👩‍🚀 \u202E")).toBe("👩‍🚀");
    expect(reactionText("\u200B")).toBe("");
  });
});

describe("isStopSignal", () => {
  it.each(["✋", "✋🏽", "🛑", "🛑\uFE0F"])("takes %s as one", (reaction) => {
    expect(isStopSignal(reaction)).toBe(true);
  });

  it.each(["👍", "✋✋", "stop"])("does not take %s as one", (reaction) => {
    expect(isStopSignal(reaction)).toBe(false);
  });
});
