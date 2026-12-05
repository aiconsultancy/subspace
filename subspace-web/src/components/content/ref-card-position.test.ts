import { describe, expect, it } from "vitest";

import { isInViewport, placeRefCard } from "./ref-card-position.ts";

const viewport = { width: 1000, height: 800 };
const card = { width: 360, height: 200 };

describe("placeRefCard", () => {
  it("goes 8px under the tile when it fits", () => {
    expect(
      placeRefCard({ top: 100, bottom: 120, left: 200 }, card, viewport),
    ).toStrictEqual({ top: 128, left: 200 });
  });

  it("goes above when there is no room below", () => {
    expect(
      placeRefCard({ top: 700, bottom: 720, left: 200 }, card, viewport),
    ).toStrictEqual({ top: 492, left: 200 });
  });

  it("keeps 16px from the sides", () => {
    expect(
      placeRefCard({ top: 100, bottom: 120, left: 900 }, card, viewport).left,
    ).toBe(624);
    expect(
      placeRefCard({ top: 100, bottom: 120, left: 4 }, card, viewport).left,
    ).toBe(16);
  });

  it("stays 8px inside the top and bottom when it fits neither way", () => {
    const tall = { width: 360, height: 700 };

    expect(
      placeRefCard({ top: 100, bottom: 120, left: 200 }, tall, viewport).top,
    ).toBe(92);
  });
});

describe("isInViewport", () => {
  it("is true while any of the tile shows", () => {
    expect(
      isInViewport({ top: -10, bottom: 5, left: 10, right: 50 }, viewport),
    ).toBe(true);
    expect(
      isInViewport({ top: -30, bottom: -10, left: 10, right: 50 }, viewport),
    ).toBe(false);
    expect(
      isInViewport({ top: 10, bottom: 30, left: 1000, right: 1050 }, viewport),
    ).toBe(false);
  });
});
