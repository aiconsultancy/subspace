import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DayLine } from "./DayLine.tsx";

const day = (date: string) => new Date(`${date}T09:00:00`).getTime();

describe("DayLine", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date("2026-12-03T23:59:50") });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("calls today yesterday once midnight has passed", () => {
    render(<DayLine time={day("2026-12-03")} />);

    expect(screen.getByText("Today")).toBeVisible();

    act(() => {
      vi.advanceTimersByTime(15_000);
    });

    expect(screen.getByText("Yesterday")).toBeVisible();
  });

  it.each([
    ["2026-11-30", "Monday 30 November"],
    ["2025-12-03", "Wednesday, 3 December 2025"],
  ])("names %s as %s", (date, label) => {
    render(<DayLine time={day(date)} />);

    expect(screen.getByText(label)).toBeVisible();
  });
});
