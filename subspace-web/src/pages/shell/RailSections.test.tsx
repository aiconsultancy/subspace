import { act, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { findFavourites } from "@/test/favourites.ts";
import { holdReads } from "@/test/hold-request.ts";
import { renderApp } from "@/test/render.tsx";

import { railWaitMs } from "./use-rail-favourites.ts";

describe("the menu below Work", () => {
  it.each(["me/document-favourites", "me/fleets"])(
    "shows after three seconds when %s never answers",
    async (path) => {
      const release = holdReads(`*/api/v1/${path}`);

      vi.useFakeTimers({ shouldAdvanceTime: true });

      try {
        await renderApp("/issues/mine");
        await screen.findByRole("link", { name: /^Inbox/u });
        expect(screen.queryByRole("link", { name: /^Admin/u })).toBeNull();
        await act(async () => {
          await vi.advanceTimersByTimeAsync(railWaitMs);
        });
        expect(screen.getByRole("link", { name: /^Admin/u })).toBeVisible();
        expect(
          screen.getByRole("list", { name: "Your initiatives" }),
        ).toBeVisible();
        // The favourites still come when they can.
        release();
        await findFavourites();
      } finally {
        vi.useRealTimers();
      }
    },
  );
});
