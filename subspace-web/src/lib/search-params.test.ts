import { describe, expect, it } from "vitest";

import { readBoolean, readString } from "./search-params.ts";

describe("readString", () => {
  it("keeps non-empty text and trims it", () => {
    expect(readString("  SUB  ")).toBe("SUB");
  });

  it("turns finite numbers into text", () => {
    expect(readString(12)).toBe("12");
  });

  it("drops empty text and other types", () => {
    expect(readString("   ")).toBeUndefined();
    expect(readString(Number.NaN)).toBeUndefined();
    expect(readString({})).toBeUndefined();
    expect(readString(undefined)).toBeUndefined();
  });
});

describe("readBoolean", () => {
  it("reads booleans and their text forms", () => {
    expect(readBoolean(true)).toBe(true);
    expect(readBoolean("true")).toBe(true);
    expect(readBoolean(false)).toBe(false);
    expect(readBoolean("false")).toBe(false);
  });

  it("drops anything else", () => {
    expect(readBoolean("yes")).toBeUndefined();
    expect(readBoolean(1)).toBeUndefined();
  });
});
