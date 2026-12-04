import { afterEach, describe, expect, it, vi } from "vitest";

import { readStoredTheme, setTheme, themeStore } from "./theme.ts";

describe("theme", () => {
  afterEach(() => {
    document.documentElement.className = "";
  });

  it("defaults to dark", () => {
    expect(readStoredTheme()).toBe("dark");
  });

  it("stores and applies a choice", () => {
    setTheme("light");

    expect(globalThis.localStorage.getItem("subspace.theme")).toBe("light");
    expect(readStoredTheme()).toBe("light");
    expect(document.documentElement).toHaveClass("light");
    expect(document.documentElement).not.toHaveClass("dark");
  });

  it("announces a choice to subscribers until they stop", () => {
    const listener = vi.fn<() => void>();
    const stop = themeStore.subscribe(listener);

    setTheme("light");

    expect(themeStore.getSnapshot()).toBe("light");
    expect(listener).toHaveBeenCalledTimes(1);

    stop();
    setTheme("dark");

    expect(listener).toHaveBeenCalledTimes(1);
    expect(themeStore.getSnapshot()).toBe("dark");
  });
});
