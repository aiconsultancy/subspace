import { cleanup, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { holdRefusal } from "@/test/held-refusal.ts";
import { countRequests } from "@/test/live-transport.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";
import { chosenRow, openSearch, searchRows } from "@/test/search.ts";

import type { Services } from "@/app/services.ts";

async function settled({ queryClient }: Services) {
  await waitFor(() => {
    expect(queryClient.isFetching()).toBe(0);
  });
}

/** Waits for the last item that a read adds to the menu. */
async function menuRead(services: Services) {
  await screen.findByRole("link", { name: /^Channels/u });
  await settled(services);
}

function menuLink(name: RegExp) {
  const menu = screen.getByRole("list", { name: "Work", hidden: true });

  return within(menu).queryByRole("link", { name, hidden: true });
}

describe("what search takes from the reads of the menu", () => {
  // Loading the app's files can take a busy machine longer than a test has.
  beforeAll(async () => {
    await renderApp("/issues/mine");
    await screen.findByRole("list", { name: "Work" }, { timeout: 50_000 });
    await Promise.all([
      import("./SearchPalette.tsx"),
      import("./NewIssue.tsx"),
    ]);
    await vi.dynamicImportSettled();
    cleanup();
    localStorage.clear();
    sessionStorage.clear();
  }, 60_000);

  it("asks only for the projects when everything is old", async () => {
    const { services } = await renderApp("/issues/mine");

    await menuRead(services);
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

  it("opens New issue without asking again who the person is", async () => {
    const { services } = await renderApp("/issues/mine");

    await menuRead(services);

    const { user, input } = await openSearch();

    await settled(services);
    await services.queryClient.invalidateQueries({ refetchType: "none" });

    const asked = countRequests(server.events, "/api/v1/me");

    await user.type(input, "new issue{Enter}");
    await screen.findByRole("dialog", { name: "New issue" });
    await settled(services);
    expect(asked()).toBe(0);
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

    await menuRead(services);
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

  it("keeps the chosen document, and keeps it in view, when the results are read again", async () => {
    const none = { items: [], hasMore: false };
    const titles = ["Release checklist", "Launch guide"];
    const scroll = vi.fn<() => void>();

    Element.prototype.scrollIntoView = scroll;
    server.use(
      http.get("*/api/v1/search", () =>
        HttpResponse.json({
          issues: none,
          decisions: none,
          projects: none,
          documents: {
            items: titles.map((title) => ({ id: title, title })),
            hasMore: false,
          },
        }),
      ),
    );

    const { services } = await renderApp("/issues/mine");
    const { user, input } = await openSearch();

    await user.type(input, "tokens");
    await screen.findByRole("option", { name: "Launch guide" });
    await user.keyboard("{ArrowDown}");
    expect(chosenRow()).toHaveTextContent(/^Launch guide$/u);

    scroll.mockClear();
    titles.unshift("Access guide");
    await services.queryClient.invalidateQueries({
      queryKey: ["global-search"],
    });
    await screen.findByRole("option", { name: "Access guide" });
    expect(chosenRow()).toHaveTextContent(/^Launch guide$/u);
    expect(scroll.mock.contexts).toStrictEqual([chosenRow()]);
  });
});
