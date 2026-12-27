import { screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { call } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";
import { openSearch, searchRows } from "@/test/search.ts";

import { searchPages } from "./use-palette-start.ts";

import type { Me } from "@/integrations/identity/types.ts";
import type { Persona } from "@/mocks/state.ts";

/** The addresses the menu links to, and those of the pages search offers. */
async function menuAndSearch(persona: Persona) {
  const { services } = await renderApp("/issues/mine", { persona });

  await openSearch();
  // Several reads decide what the menu shows.
  await waitFor(() => {
    expect(services.queryClient.isFetching()).toBe(0);
  });

  const rail = document.querySelector<HTMLElement>("#app-rail");
  const rows = searchRows("Go to");

  if (rail === null) throw new Error("No main menu");

  return {
    menu: within(rail)
      .getAllByRole("link", { hidden: true })
      .map((link) => new URL((link as HTMLAnchorElement).href).pathname),
    search: rows.map(
      (row) =>
        searchPages.find(({ title }) => [title, `${title}Admin`].includes(row))
          ?.to,
    ),
  };
}

describe("the pages search offers", () => {
  it.each([
    "admin",
    "owner",
    "project-admin",
    "contributor",
    "viewer",
  ] as const)("are the ones the menu links to for a %s", async (persona) => {
    const { menu, search } = await menuAndSearch(persona);

    expect(new Set(search)).toStrictEqual(new Set(menu));
  });

  it("are the ones the menu links to on an older API", async () => {
    const { body: me } = await call<Me>("/me");

    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json({ ...me, features: ["globalSearch"] }),
      ),
    );

    const { menu, search } = await menuAndSearch("admin");

    expect(new Set(search)).toStrictEqual(new Set(menu));
    expect(search).not.toContain("/project-evidence");
  });

  it("include the administration pages under their area", async () => {
    const { router } = await renderApp("/issues/mine");
    const { user, input } = await openSearch();

    await user.type(input, "admin");
    expect(searchRows("Go to")).toHaveLength(4);
    await user.click(screen.getByRole("option", { name: /^Fleet activity/u }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/admin/fleet-activity");
    });
  });

  // An empty answer keeps the first row the same before and after it arrives.
  it.each([
    ["nothing", "", "/issues/mine"],
    ["“in”", "in", "/inbox"],
    ["“issue”", "issue", "/issues/mine"],
  ])("still open with Enter after %s", async (_, text, path) => {
    const empty = { items: [], hasMore: false };

    server.use(
      http.get("*/api/v1/search", () =>
        HttpResponse.json({ issues: empty, decisions: empty, projects: empty }),
      ),
    );

    const { router } = await renderApp("/decisions");
    const { user, input } = await openSearch();

    await user.type(input, `${text}{Enter}`);
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(path);
    });
  });
});
