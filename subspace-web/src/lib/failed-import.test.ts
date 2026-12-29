import { afterEach, describe, expect, it, vi } from "vitest";

import { isFailedImport, stayWhenOffline } from "@/lib/failed-import.ts";

const missing = "Failed to fetch dynamically imported module: /assets/a.js";

function failedImport() {
  const event = new Event("vite:preloadError");

  return Object.assign(event, { payload: new Error(missing) });
}

describe("a page's file that does not download", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    missing,
    "error loading dynamically imported module: /assets/a.js",
    "Importing a module script failed.",
    "Unable to preload CSS for /assets/a.css",
  ])("is told from a refused request: %s", (message) => {
    expect(isFailedImport(new TypeError(message))).toBe(true);
    expect(isFailedImport(new Error("The request failed."))).toBe(false);
  });

  it("leaves the router's reload alone with a connection", () => {
    const event = failedImport();

    stayWhenOffline(event);

    expect(event.payload.message).toBe(missing);
  });

  it("keeps the app offline, where a reload would lose it", () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const event = failedImport();

    stayWhenOffline(event);

    expect(event.payload.message).toBe(`Offline: ${missing}`);
    expect(isFailedImport(event.payload)).toBe(true);
  });
});
