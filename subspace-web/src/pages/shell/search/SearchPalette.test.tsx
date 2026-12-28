import { screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it } from "vitest";

import { clearRecentSearches } from "@/lib/search-recents.ts";
import { countRequests } from "@/test/live-transport.ts";
import { call } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";
import { openSearch, searchRows } from "@/test/search.ts";

import type { Me } from "@/integrations/identity/types.ts";

const empty = { items: [], hasMore: false };

describe("Global search", () => {
  it("distinguishes identical titles and still shows older results without context", async () => {
    const title = "Publish release notes";
    const projectKey = "PLAT";

    server.use(
      http.get("*/api/v1/search", () =>
        HttpResponse.json({
          issues: {
            items: [
              {
                id: "1",
                identifier: "PLAT-1",
                title,
                projectKey,
                type: "tracker",
                stateName: "In review",
                stateType: "started",
              },
              {
                id: "2",
                identifier: "PLAT-2",
                title,
                projectKey,
                type: "issue",
                stateName: "Done",
                stateType: "completed",
              },
              { id: "3", identifier: "PLAT-3", title, projectKey },
            ],
            hasMore: false,
          },
          decisions: {
            items: [
              {
                id: "4",
                identifier: "D-00004-PLAT",
                title,
                projectKey,
                status: "accepted",
                decidedOn: "2026-10-12",
              },
              { id: "5", identifier: "D-00005-PLAT", title, projectKey },
            ],
            hasMore: false,
          },
          projects: { items: [], hasMore: false },
        }),
      ),
    );

    await renderApp("/issues/mine");

    const { user, input } = await openSearch();

    await user.type(input, "Publish");

    await expect(
      screen.findByRole("option", {
        name: /^Publish release notes\s*Tracker · In review\s*PLAT-1$/u,
      }),
    ).resolves.toBeVisible();
    expect(
      screen.getByRole("option", {
        name: /^Publish release notes\s*Issue · Done\s*PLAT-2$/u,
      }),
    ).toBeVisible();
    expect(
      screen.getByRole("option", { name: /^Publish release notes\s*PLAT-3$/u }),
    ).toBeVisible();
    expect(
      screen.getByRole("option", {
        name: /^Publish release notes\s*Accepted · 12 Oct 2026\s*D-00004-PLAT$/u,
      }),
    ).toBeVisible();
    expect(
      screen.getByRole("option", {
        name: /^Publish release notes\s*D-00005-PLAT$/u,
      }),
    ).toBeVisible();
  });

  it("opens without asking again who awaits access", async () => {
    const { services } = await renderApp("/issues/mine");
    const asked = countRequests(server.events, "/api/v1/users");

    await waitFor(() => {
      expect(services.queryClient.isFetching()).toBe(0);
    });
    // As old as after half a minute, when a new reader would ask again.
    await services.queryClient.invalidateQueries({ refetchType: "none" });

    const before = asked();

    await openSearch();
    await waitFor(() => {
      expect(services.queryClient.isFetching()).toBe(0);
    });
    expect(asked()).toBe(before);
  });

  it.each([
    ["a page", "inbox", "1 result"],
    ["an action", "give access", "1 result"],
    ["a typed key and its action", "PLAT-999", "2 results"],
    ["nothing", "unmatched", "0 results"],
  ])("counts %s when no record matches", async (_, text, count) => {
    server.use(
      http.get("*/api/v1/search", () =>
        HttpResponse.json({
          issues: empty,
          decisions: empty,
          documents: empty,
          projects: empty,
        }),
      ),
    );
    await renderApp("/issues/mine");

    const { user, input } = await openSearch();

    await user.type(input, text);
    await expect(screen.findByText(count)).resolves.toBeVisible();
  });
});

describe("documents in search", () => {
  afterEach(() => {
    clearRecentSearches();
  });

  it("opens a found document in its project and remembers it", async () => {
    const { router } = await renderApp("/issues/mine");
    const { user, input } = await openSearch();

    await user.type(input, "Release checklist");

    const found = await screen.findByRole("option", {
      name: "Release checklist",
    });

    expect(searchRows("Documents")).toStrictEqual(["Release checklist"]);
    await user.click(found);
    await expect(
      screen.findByRole("heading", { level: 1, name: "Release checklist" }),
    ).resolves.toBeVisible();
    expect(router.state.location.pathname).toBe(
      "/projects/PLAT/documents/00000000-0000-4000-8000-000000000902",
    );

    await openSearch();
    expect(searchRows("Recent")).toStrictEqual(["Release checklist"]);
  });

  it("opens a document in the project chosen in search", async () => {
    const { router } = await renderApp("/issues/mine");
    const { user, input } = await openSearch();
    const id = "00000000-0000-4000-8000-000000000902";

    // MOB links to this document, whose home is PLAT.
    server.use(
      http.get("*/api/v1/search", () =>
        HttpResponse.json({
          issues: empty,
          decisions: empty,
          projects: empty,
          documents: {
            items: [{ id, title: "Release checklist" }],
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
      `/projects/MOB/documents/${id}`,
    );
  });

  it("asks for documents alone with the Documents filter", async () => {
    await renderApp("/issues/mine");

    const { user, input } = await openSearch();

    await user.click(screen.getByRole("button", { name: "Documents" }));
    await user.type(input, "platform");

    await expect(
      screen.findByRole("option", { name: "Platform API architecture" }),
    ).resolves.toBeVisible();
    expect(searchRows("Projects")).toStrictEqual([]);
    expect(searchRows("Go to")).toStrictEqual([]);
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
