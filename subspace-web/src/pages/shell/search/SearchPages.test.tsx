import { waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { adminPages } from "@/pages/admin/admin-pages.ts";
import {
  initiativeDirectoryPage,
  workPages,
} from "@/pages/shell/work-pages.ts";
import { call } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";
import { linkedPages, openSearch, searchRows } from "@/test/search.ts";

import type { Me } from "@/integrations/identity/types.ts";

/** The addresses of the pages search offers now. */
async function searchedPages({
  services,
}: Awaited<ReturnType<typeof renderApp>>) {
  // Several reads decide what is offered.
  await waitFor(() => {
    expect(services.queryClient.isFetching()).toBe(0);
  });

  const { body: administrator } = await call<Me>("/me");

  const known = [
    ...workPages(administrator),
    initiativeDirectoryPage,
    ...adminPages(administrator),
  ];

  return new Set(
    searchRows("Go to").map(
      (row) =>
        known.find(({ title }) => [title, `${title}Admin`].includes(row))?.to,
    ),
  );
}

describe("the pages search offers", () => {
  it.each([
    "admin",
    "owner",
    "project-admin",
    "contributor",
    "viewer",
  ] as const)(
    "are the ones the menu and the Admin tabs link to for a %s",
    async (persona) => {
      const app = await renderApp("/issues/mine", { persona });
      const { user } = await openSearch();
      const searched = await searchedPages(app);

      await user.keyboard("{Escape}");
      await expect(linkedPages(user)).resolves.toStrictEqual(searched);
    },
  );

  it("are the ones linked to on an older API", async () => {
    const { body: me } = await call<Me>("/me");

    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json({ ...me, features: ["globalSearch"] }),
      ),
      http.get("*/api/v1/notifications/unread-counts", () =>
        HttpResponse.json({}, { status: 404 }),
      ),
    );

    const app = await renderApp("/issues/mine");
    const { user } = await openSearch();
    const searched = await searchedPages(app);

    expect(searched).not.toContain("/project-evidence");
    expect(searched).not.toContain("/inbox");
    await user.keyboard("{Escape}");
    await expect(linkedPages(user)).resolves.toStrictEqual(searched);
  });

  it.each([
    [
      "admin",
      ["People", "Access", "Fleet access", "Fleet activity", "Organisation"],
    ],
    ["fleets", ["Fleet access", "Fleet activity"]],
    ["document types", ["Organisation"]],
    // Only the start of “Admin” counts.
    ["min", []],
  ])("include the administration pages found by “%s”", async (text, titles) => {
    await renderApp("/issues/mine");

    const { user, input } = await openSearch();

    await user.type(input, text);
    expect(searchRows("Go to")).toStrictEqual(
      titles.map((title) => `${title}Admin`),
    );
  });

  // An empty answer keeps the first row the same before and after it arrives.
  it.each([
    ["nothing", "", "/issues/mine"],
    ["“in”", "in", "/inbox"],
    ["“needs”", "needs", "/"],
    ["“issue”", "issue", "/issues/mine"],
    ["“initiatives”", "initiatives", "/initiatives"],
    ["“document types”", "document types", "/admin/document-types"],
  ])("open with Enter after %s", async (_, text, path) => {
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

  it("open Fleet activity on the failures, as its tab does", async () => {
    const { router } = await renderApp("/issues/mine");
    const { user, input } = await openSearch();

    await user.type(input, "fleet activity{Enter}");
    await waitFor(() => {
      expect(router.state.location).toMatchObject({
        pathname: "/admin/fleet-activity",
        search: { outcome: "failed" },
      });
    });
  });
});
