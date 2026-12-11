import { describe, expect, it } from "vitest";

import { fxHashOf } from "./fx-hash.ts";
import { avatarHueOf, firstNameOf, initialsOf } from "./names.ts";

describe("initialsOf", () => {
  it.each([
    ["Ada Kim", "AK"],
    ["Rui Barros Silva", "RB"],
    ["perseus", "PE"],
    ["  ", ""],
    ["Å", "Å"],
  ])("gives %s the initials %s", (name, initials) => {
    expect(initialsOf(name)).toBe(initials);
  });
});

describe("firstNameOf", () => {
  it("takes the first word", () => {
    expect(firstNameOf(" Ada Kim ")).toBe("Ada");
  });
});

describe("fxHashOf", () => {
  /* Vectors from rustc-hash 2.1.3's FxBuildHasher.hash_one(&str). */
  it.each([
    ["AK", 16_317_512_180_049_615_754n],
    ["A", 327_949_819_455_396_554n],
    ["ÅB", 195_168_205_292_658_473n],
    ["XYZW", 12_895_264_068_637_600_003n],
    ["ABCDEFGHIJ", 6_341_903_989_642_884_193n],
    ["ABCDEFGHIJKLMNOPQRS", 9_456_613_966_872_803_337n],
  ])("hashes %s as the desktop app does", (text, hash) => {
    expect(fxHashOf(text)).toBe(hash);
  });
});

describe("avatarHueOf", () => {
  it.each([
    ["AK", 300],
    ["RB", 270],
    ["OR", 330],
    ["LY", 0],
  ])("puts %s at %i degrees", (initials, hue) => {
    expect(avatarHueOf(initials)).toBe(hue);
  });
});
