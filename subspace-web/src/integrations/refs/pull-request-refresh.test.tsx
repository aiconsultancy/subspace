import { focusManager } from "@tanstack/react-query";
import { act, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { assert, describe, expect, it, vi } from "vitest";

import { pullRequestCards } from "@/mocks/fixtures/pull-requests.ts";
import { allRecords, saveRecord } from "@/mocks/handlers/decisions-store.ts";
import { countRequests } from "@/test/live-transport.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

import { refKeys } from "./keys.ts";

const references = ["marsh/tracker#43", "marsh/tracker#47"];

/** The marks of the title's tiles; a mark's colour is its state. */
async function marks() {
  const tiles = await Promise.all(
    references.map(async (name) => screen.findByRole("link", { name })),
  );

  return tiles.map((tile) => tile.firstElementChild);
}

function mergeAll() {
  server.use(
    http.post("*/api/v1/resolve", () =>
      HttpResponse.json({
        items: pullRequestCards.map((card) => ({
          reference: `${card.repository}#${card.number}`,
          kind: "pullRequest",
          status: "available",
          pullRequest: { ...card, state: "merged" },
        })),
      }),
    ),
  );
}

function passMinute() {
  act(() => {
    vi.advanceTimersByTime(60_000);
  });
}

describe("usePullRequestRefresh", () => {
  it("reads every tile again in one call a minute, while the page is visible", async () => {
    const record = allRecords().find(
      ({ identifier }) => identifier === "D-00042-PLAT",
    );

    assert(record);
    saveRecord({ ...record, title: `Ship ${references.join(" and ")}` });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });

    try {
      const calls = countRequests(server.events, "/api/v1/resolve");
      const { services } = await renderApp("/decisions/D-00042-PLAT");
      const [first, second] = await marks();
      expect(first).toHaveClass("text-tone-green");
      mergeAll();

      focusManager.setFocused(false);
      passMinute();
      expect(
        services.queryClient.isFetching({ queryKey: refKeys.pullRequests }),
      ).toBe(0);
      focusManager.setFocused(true);

      passMinute();
      await waitFor(() => {
        expect(first).toHaveClass("text-tone-magenta");
      });
      expect(second).toHaveClass("text-tone-magenta");
      expect(calls()).toBe(2);
    } finally {
      focusManager.setFocused(undefined);
      vi.useRealTimers();
    }
  });
});
