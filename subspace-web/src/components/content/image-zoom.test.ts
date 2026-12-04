import { describe, expect, it } from "vitest";

import { fitScaleFor, zoomIn, zoomOut, zoomPercent } from "./image-zoom.ts";

describe("image zoom", () => {
  it("zooms in from Fit to the next step above the fitted scale", () => {
    expect(zoomIn(null, 0.6)).toBe(0.75);
    expect(zoomIn(null, 1)).toBe(1.5);
    expect(zoomIn(1.5, 0.6)).toBe(2);
    expect(zoomIn(4, 0.6)).toBe(4);
  });

  it("zooms out to Fit at or below the fitted scale", () => {
    expect(zoomOut(2, 0.6)).toBe(1.5);
    expect(zoomOut(0.75, 0.6)).toBeNull();
    expect(zoomOut(1, 0.75)).toBeNull();
    expect(zoomOut(null, 0.6)).toBeNull();
  });

  it("writes the percentage and never fits above 100%", () => {
    expect(zoomPercent(1.5)).toBe("150%");
    expect(
      fitScaleFor({ width: 400, height: 300 }, { width: 800, height: 600 }),
    ).toBe(1);
    expect(
      fitScaleFor({ width: 1600, height: 600 }, { width: 800, height: 600 }),
    ).toBe(0.5);
    expect(fitScaleFor({ width: 0, height: 0 }, { width: 8, height: 6 })).toBe(
      1,
    );
  });
});
