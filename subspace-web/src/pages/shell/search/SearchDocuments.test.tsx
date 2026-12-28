import { screen } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { clearRecentSearches } from "@/lib/search-recents.ts";
import { call } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";
import { loadSearch, openSearch, searchRows } from "@/test/search.ts";

import type { Me } from "@/integrations/identity/types.ts";

const empty = { items: [], hasMore: false };
const checklist = "00000000-0000-4000-8000-000000000902";

describe("documents in search", () => {
  beforeAll(
    async () => loadSearch(`/projects/MOB/documents/${checklist}`),
    60_000,
  );

  afterEach(() => {
    clearRecentSearches();
  });

  it("opens a document in the project chosen in search", async () => {
    const { router } = await renderApp("/issues/mine");
    const { user, input } = await openSearch();

    // MOB links to this document, whose home is PLAT.
    server.use(
      http.get("*/api/v1/search", () =>
        HttpResponse.json({
          issues: empty,
          decisions: empty,
          projects: empty,
          documents: {
            items: [{ id: checklist, title: "Release checklist" }],
            hasMore: false,
          },
        }),
      ),
    );
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Search project" }),
      "MOB",
    );
    await user.type(input, "checklist");
    await user.click(
      await screen.findByRole("option", { name: "Release checklist" }),
    );
    await screen.findByRole("article", { name: "Release checklist" });
    expect(router.state.location.pathname).toBe(
      `/projects/MOB/documents/${checklist}`,
    );
  });

  it("opens a typed document key without remembering it", async () => {
    const { router } = await renderApp("/issues/mine");
    const { user, input } = await openSearch();

    await user.type(input, "plat-doc-4");
    expect(searchRows("Open")).toStrictEqual(["Open PLAT-DOC-4"]);
    await user.keyboard("{Enter}");
    await expect(
      screen.findByRole("heading", { level: 1, name: "PLAT-DOC-4" }),
    ).resolves.toBeVisible();
    expect(router.state.location.pathname).toBe("/documents/PLAT-DOC-4");

    await openSearch();
    expect(searchRows("Recent")).toStrictEqual([]);
  });

  it("works against an API that does not search documents yet", async () => {
    const { body: me } = await call<Me>("/me");

    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json({ ...me, features: ["globalSearch"] }),
      ),
      http.get("*/api/v1/search", () =>
        HttpResponse.json({ issues: empty, decisions: empty, projects: empty }),
      ),
    );
    await renderApp("/issues/mine");

    const { user, input } = await openSearch();

    expect(screen.getByRole("button", { name: "Projects" })).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Documents" }),
    ).not.toBeInTheDocument();
    await user.type(input, "Release checklist");
    await expect(screen.findByText("0 results")).resolves.toBeVisible();
  });
});
