import { act, screen } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";

import { favouritesRefreshMs } from "@/integrations/documents/favourites.ts";
import { webDocumentIds } from "@/mocks/fixtures/web/ids.ts";
import { findFavourites, shownFavourites } from "@/test/favourites.ts";
import { renderLive } from "@/test/live-transport.ts";
import { call, send } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

const brief = "Customer portal brief";

/** Answers with the favourites over two pages. */
const twoPages = (items: readonly object[]) =>
  http.get("*/api/v1/me/document-favourites", ({ request }) => {
    const second = new URL(request.url).searchParams.has("cursor");

    return HttpResponse.json({
      items: second ? items.slice(2) : items.slice(0, 2),
      nextCursor: second ? null : "2",
      totalCount: items.length,
    });
  });

describe("favourites that change elsewhere", () => {
  it("show one that another device added, without a reload", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });

    try {
      await renderLive("/issues/mine");
      await findFavourites();
      await send("PUT", `/me/document-favourites/${webDocumentIds.brief}`, {});
      expect(shownFavourites()).not.toContain(brief);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(favouritesRefreshMs);
      });
      await expect(
        screen.findByRole("link", { name: brief }),
      ).resolves.toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });

  it("list more than one page holds", async () => {
    const { body } = await call<{ readonly items: readonly object[] }>(
      "/me/document-favourites",
    );

    server.use(twoPages(body.items));
    await renderApp("/issues/mine");
    await findFavourites();
    expect(shownFavourites()).toHaveLength(3);
  });
});
