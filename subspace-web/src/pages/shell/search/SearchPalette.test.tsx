import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it } from "vitest";

import { clearRecentSearches } from "@/lib/search-recents.ts";
import { call } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

import type { Me } from "@/integrations/identity/types.ts";
import type { Persona } from "@/mocks/state.ts";

const empty = { items: [], hasMore: false };

async function openSearch() {
  const user = userEvent.setup();

  await user.click(
    await screen.findByRole("button", { name: "Search workspace" }),
  );

  const input = await screen.findByRole("combobox", { name: /Search issues/u });

  return { user, input };
}

/** The names of a group's results, or none when the group is not shown. */
function groupRows(name: string) {
  const group = screen.queryByRole("group", { name });

  return group === null
    ? []
    : within(group)
        .getAllByRole("option")
        .map((row) => row.textContent);
}

/** The page shortcuts once every read that decides them has settled. */
async function pagesFor(persona: Persona) {
  const { services } = await renderApp("/issues/mine", { persona });

  await openSearch();
  await waitFor(() => {
    expect(services.queryClient.isFetching()).toBe(0);
  });

  return groupRows("Go to");
}

function groupOrder() {
  return within(screen.getByRole("listbox"))
    .getAllByRole("group")
    .map((group) => group.getAttribute("aria-label"));
}

const everyone = [
  "Issues",
  "Trackers",
  "Decisions",
  "Projects",
  "Documents",
  "Project evidence",
];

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

    const user = userEvent.setup();

    await renderApp("/issues/mine");
    await user.click(
      await screen.findByRole("button", { name: "Search workspace" }),
    );
    await user.type(
      await screen.findByRole("combobox", { name: /Search issues/u }),
      "Publish",
    );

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

    expect(groupRows("Documents")).toStrictEqual(["Release checklist"]);
    await user.click(found);
    await expect(
      screen.findByRole("heading", { level: 1, name: "Release checklist" }),
    ).resolves.toBeVisible();
    expect(router.state.location.pathname).toBe(
      "/projects/PLAT/documents/00000000-0000-4000-8000-000000000902",
    );

    await openSearch();
    expect(groupRows("Recent")).toStrictEqual(["Release checklist"]);
  });

  it("asks for documents alone with the Documents filter", async () => {
    await renderApp("/issues/mine");

    const { user, input } = await openSearch();

    await user.click(screen.getByRole("button", { name: "Documents" }));
    await user.type(input, "platform");

    await expect(
      screen.findByRole("option", { name: "Platform API architecture" }),
    ).resolves.toBeVisible();
    expect(groupRows("Projects")).toStrictEqual([]);
    expect(groupRows("Go to")).toStrictEqual([]);
  });

  it("opens a typed document key without remembering it", async () => {
    const { router } = await renderApp("/issues/mine");
    const { user, input } = await openSearch();

    await user.type(input, "plat-doc-4");
    expect(groupRows("Open")).toStrictEqual(["Open PLAT-DOC-4"]);
    await user.keyboard("{Enter}");
    await expect(
      screen.findByRole("heading", { level: 1, name: "PLAT-DOC-4" }),
    ).resolves.toBeVisible();
    expect(router.state.location.pathname).toBe("/documents/PLAT-DOC-4");

    await openSearch();
    expect(groupRows("Recent")).toStrictEqual([]);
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

describe("pages in search", () => {
  it("offers an administrator every page of the menu", async () => {
    await expect(pagesFor("admin")).resolves.toStrictEqual([
      "My issues",
      "Inbox",
      "Channels",
      ...everyone,
      "PeopleAdmin",
      "Initiatives and accessAdmin",
      "Fleet accessAdmin",
      "Fleet activityAdmin",
    ]);
  });

  it("offers others only the pages their menu has", async () => {
    await expect(pagesFor("viewer")).resolves.toStrictEqual([
      "My issues",
      "Inbox",
      ...everyone,
      "Fleet accessAdmin",
    ]);
  });

  it("finds the administration pages by their area", async () => {
    const { router } = await renderApp("/issues/mine");
    const { user, input } = await openSearch();

    await user.type(input, "admin");
    expect(groupRows("Go to")).toHaveLength(4);
    await user.click(screen.getByRole("option", { name: /^Fleet activity/u }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/admin/fleet-activity");
    });
  });
});

describe("actions in search", () => {
  it("starts a new issue over the page, in its project", async () => {
    const { router } = await renderApp("/decisions?project=MOB");
    const { user, input } = await openSearch();

    await user.type(input, "new");
    await user.keyboard("{Enter}");

    const drawer = await screen.findByRole("dialog", { name: "New issue" });

    expect(
      within(drawer).getByRole("combobox", { name: "Project" }),
    ).toHaveDisplayValue(/^MOB/u);
    expect(router.state.location.href).toBe("/decisions?project=MOB");
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
    expect(
      screen.getByRole("button", { name: "Search workspace" }),
    ).toHaveFocus();
  });

  it("asks before leaving the page drops a new issue, then closes it", async () => {
    const { router } = await renderApp("/decisions");
    const { user, input } = await openSearch();

    await user.type(input, "new issue{Enter}");
    await user.type(
      await screen.findByRole("textbox", { name: "Title" }),
      "Draft",
    );
    act(() => {
      void router.navigate({ href: "/inbox" });
    });
    await user.click(await screen.findByRole("button", { name: "Discard" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
    expect(router.state.location.pathname).toBe("/inbox");
  });

  it("opens Give access on People and leaves the address clean", async () => {
    const { router } = await renderApp("/issues/mine");
    const { user, input } = await openSearch();

    await user.type(input, "give");
    await user.keyboard("{Enter}");

    const drawer = await screen.findByRole("dialog", { name: "Give access" });

    expect(
      within(drawer).getByRole("combobox", { name: "Person" }),
    ).toHaveDisplayValue("Choose a person");
    expect(
      within(drawer).getByRole("combobox", { name: "Initiative" }),
    ).toBeVisible();
    await waitFor(() => {
      expect(router.state.location.href).toBe("/admin/people");
    });
  });

  it.each([
    ["contributor", ["New issue"]],
    ["viewer", []],
  ] as const)("offers a %s only what they may do", async (persona, rows) => {
    await renderApp("/issues/mine", { persona });
    await openSearch();

    expect(groupRows("Actions")).toStrictEqual(rows);
  });

  it("puts actions first only while one's name is being typed", async () => {
    await renderApp("/issues/mine");

    const { user, input } = await openSearch();

    await user.type(input, "issue");
    await screen.findByRole("option", { name: /PLAT-2$/u });
    expect(groupOrder()).toStrictEqual([
      "Issues",
      "Decisions",
      "Actions",
      "Go to",
    ]);
    await user.clear(input);
    await user.type(input, "New I");
    expect(groupOrder()).toStrictEqual(["Actions"]);
  });
});
