import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { hoverCardStore } from "./hover-card-store.ts";

describe("a hover card family", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("opens after its delay and closes after leaving, unless the pointer comes back", () => {
    const cards = hoverCardStore({ openDelayMs: 400, closeDelayMs: 200 });

    cards.hover("a");
    vi.advanceTimersByTime(400);

    expect(cards.get()).toStrictEqual({ owner: "a", mode: "hover" });

    cards.leave("a");
    cards.hover("a");
    vi.advanceTimersByTime(400);

    expect(cards.get()?.owner).toBe("a");

    cards.leave("a");
    cards.keep("a");
    vi.advanceTimersByTime(400);

    expect(cards.get()?.owner).toBe("a");
  });

  it("lets another trigger's pass leave the close running", () => {
    const cards = hoverCardStore({ openDelayMs: 400, closeDelayMs: 200 });

    cards.hover("a");
    vi.advanceTimersByTime(400);
    cards.leave("a");
    cards.hover("b");
    cards.keep("b");
    cards.leave("b");
    vi.advanceTimersByTime(400);

    expect(cards.get()).toBeNull();
  });

  it("opens nothing while held, nor while gated and not enabled", () => {
    const gated = hoverCardStore({
      openDelayMs: 0,
      closeDelayMs: 0,
      gated: true,
    });

    gated.focus("a");

    expect(gated.get()).toBeNull();

    const disable = gated.enable();
    const release = gated.hold();

    gated.focus("a");

    expect(gated.get()).toBeNull();

    release();
    gated.focus("a");

    expect(gated.get()).toStrictEqual({ owner: "a", mode: "focus" });

    disable();

    expect(gated.get()).toBeNull();
  });
});
