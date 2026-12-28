import { screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { holdRefusal } from "@/test/held-refusal.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";
import { openSearch, searchRows } from "@/test/search.ts";

import type { Services } from "@/app/services.ts";

async function settled({ queryClient }: Services) {
  await waitFor(() => {
    expect(queryClient.isFetching()).toBe(0);
  });
}

function menuLink(name: RegExp) {
  const menu = screen.getByRole("list", { name: "Work", hidden: true });

  return within(menu).queryByRole("link", { name, hidden: true });
}

function chosenRow() {
  const rows = screen.getByRole("listbox", { name: "Search results" });

  return within(rows).getByRole("option", { selected: true });
}

describe("what search takes from the reads of the menu", () => {
  it("asks only for the projects when everything is old", async () => {
    const { services } = await renderApp("/issues/mine");

    await screen.findByRole("link", { name: /^Channels/u });
    await settled(services);
    // As old as after a minute, when a new reader would ask again.
    await services.queryClient.invalidateQueries({ refetchType: "none" });

    const asked: string[] = [];

    server.events.on("request:start", ({ request }) => {
      asked.push(new URL(request.url).pathname);
    });
    await openSearch();
    await settled(services);

    expect(new Set(asked)).toStrictEqual(new Set(["/api/v1/projects"]));
  });

  it("keeps a refused Inbox out of the menu and of the results", async () => {
    const path = "*/api/v1/notifications/unread-counts";

    // The first read is refused at once, and any other later.
    holdRefusal(path, 403);
    server.use(
      http.get(path, () => HttpResponse.json({}, { status: 403 }), {
        once: true,
      }),
    );

    const { services } = await renderApp("/issues/mine");

    await screen.findByRole("link", { name: /^Channels/u });
    await settled(services);
    expect(menuLink(/^Inbox/u)).not.toBeInTheDocument();

    await openSearch();
    await screen.findByRole("option", { name: "Channels" });
    expect(menuLink(/^Inbox/u)).not.toBeInTheDocument();
    expect(searchRows("Go to")).not.toContain("Inbox");
  });

  it("adds Channels when the menu has read it, and keeps the chosen row", async () => {
    const held = Promise.withResolvers<undefined>();

    // The arrow keys scroll to the row, which jsdom cannot do.
    Element.prototype.scrollIntoView = () => undefined;
    server.use(
      http.get("*/api/v1/me/fleets", async () => {
        await held.promise;

        return undefined;
      }),
    );
    await renderApp("/issues/mine");

    const { user } = await openSearch();

    await user.keyboard("{ArrowDown>3/}");
    expect(chosenRow()).toHaveTextContent(/^Issues$/u);
    expect(searchRows("Go to")).not.toContain("Channels");

    held.resolve(undefined);
    await screen.findByRole("option", { name: "Channels" });
    expect(chosenRow()).toHaveTextContent(/^Issues$/u);
  });
});
