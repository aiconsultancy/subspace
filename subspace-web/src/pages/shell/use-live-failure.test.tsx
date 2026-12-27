import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { useLiveFailure } from "./use-live-failure.ts";

import type { LiveStatus } from "@/lib/live/live-updates.ts";

function follow(...statuses: LiveStatus[]) {
  const { result, rerender } = renderHook(
    ({ status }: { readonly status: LiveStatus }) => useLiveFailure(status),
    { initialProps: { status: "off" } },
  );

  return statuses.map((status) => {
    rerender({ status });

    return result.current;
  });
}

describe("useLiveFailure", () => {
  it("is not raised by the first connection or a routine reconnection", () => {
    expect(
      follow("connecting", "live", "reconnecting", "live", "idle"),
    ).toStrictEqual([false, false, false, false, false]);
  });

  it("holds from a failure until updates are back, through each retry", () => {
    expect(
      follow(
        "connecting",
        "unavailable",
        "connecting",
        "unavailable",
        "live",
        "reconnecting",
        "unavailable",
        "reconnecting",
        "live",
      ),
    ).toStrictEqual([false, true, true, true, false, false, true, true, false]);
  });

  it("clears when the connection is no longer wanted", () => {
    expect(follow("unavailable", "idle", "connecting")).toStrictEqual([
      true,
      false,
      false,
    ]);
    expect(follow("unavailable", "off")).toStrictEqual([true, false]);
  });
});
