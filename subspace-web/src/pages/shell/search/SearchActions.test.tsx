import { act, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { renderApp } from "@/test/render.tsx";
import { openSearch, searchGroups, searchRows } from "@/test/search.ts";

/** Opens New issue from search and returns its drawer. */
async function newIssue({
  user,
  input,
}: Awaited<ReturnType<typeof openSearch>>) {
  await user.type(input, "new issue{Enter}");

  return within(await screen.findByRole("dialog", { name: "New issue" }));
}

const searchButton = () =>
  screen.getByRole("button", { name: "Search workspace" });

describe("the actions search offers", () => {
  it.each([
    ["admin", ["New issue", "Give accessAdmin"]],
    ["contributor", ["New issue"]],
    ["viewer", []],
  ] as const)("offers a %s only what they may do", async (persona, rows) => {
    await renderApp("/issues/mine", { persona });
    await openSearch();

    expect(searchRows("Actions")).toStrictEqual(rows);
  });

  it("puts actions first only while one's name is being typed", async () => {
    await renderApp("/issues/mine");

    const { user, input } = await openSearch();

    expect(searchGroups()).toStrictEqual(["Go to", "Actions"]);
    await user.type(input, "issue");
    await screen.findByRole("option", { name: /PLAT-2$/u });
    expect(searchGroups()).toStrictEqual([
      "Issues",
      "Decisions",
      "Go to",
      "Actions",
    ]);
    await user.clear(input);
    await user.type(input, "New I");
    expect(searchGroups()).toStrictEqual(["Actions"]);
  });
});

describe("New issue from search", () => {
  it("opens over the page, in its project, and gives focus back", async () => {
    const { router } = await renderApp("/decisions?project=MOB");
    const search = await openSearch();
    const drawer = await newIssue(search);

    expect(
      drawer.getByRole("combobox", { name: "Project" }),
    ).toHaveDisplayValue(/^MOB/u);
    expect(router.state.location.href).toBe("/decisions?project=MOB");
    await search.user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
    expect(searchButton()).toHaveFocus();
  });

  it("starts in the project chosen in search", async () => {
    await renderApp("/decisions?project=PLAT");

    const search = await openSearch();

    await search.user.selectOptions(
      screen.getByRole("combobox", { name: "Search project" }),
      "MOB",
    );

    const drawer = await newIssue(search);

    expect(
      drawer.getByRole("combobox", { name: "Project" }),
    ).toHaveDisplayValue(/^MOB/u);
  });

  // The Inbox has no project of its own, so its route does not read one.
  it.each(["123", "true", "[1]"])(
    "opens on a page whose address says project=%s",
    async (project) => {
      await renderApp(`/inbox?project=${encodeURIComponent(project)}`);

      const drawer = await newIssue(await openSearch());

      expect(drawer.getByRole("textbox", { name: "Title" })).toBeVisible();
    },
  );

  it("asks before leaving the page drops a new issue, then closes it", async () => {
    const { router } = await renderApp("/decisions");
    const search = await openSearch();
    const drawer = await newIssue(search);

    await search.user.type(
      drawer.getByRole("textbox", { name: "Title" }),
      "Draft",
    );
    act(() => {
      void router.navigate({ href: "/inbox" });
    });
    await search.user.click(
      await screen.findByRole("button", { name: "Discard" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
    expect(router.state.location.pathname).toBe("/inbox");
  });
});

describe("Give access from search", () => {
  it("opens on People and leaves the address clean", async () => {
    const { router } = await renderApp("/issues/mine");
    const { user, input } = await openSearch();

    await user.type(input, "give{Enter}");

    const drawer = within(
      await screen.findByRole("dialog", { name: "Give access" }),
    );

    expect(drawer.getByRole("combobox", { name: "Person" })).toHaveDisplayValue(
      "Choose a person",
    );
    expect(drawer.getByRole("combobox", { name: "Initiative" })).toBeVisible();
    await waitFor(() => {
      expect(router.state.location.href).toBe("/admin/people");
    });
  });

  it("keeps the project People is showing, and adds no step to Back", async () => {
    const { router } = await renderApp("/admin/people?project=PLAT");
    const { user, input } = await openSearch();
    const steps = router.history.length;

    await user.type(input, "give{Enter}");
    await screen.findByRole("dialog", { name: "Give access" });
    await waitFor(() => {
      expect(router.state.location.href).toBe("/admin/people?project=PLAT");
    });
    expect(router.history).toHaveLength(steps);
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(searchButton()).toHaveFocus();
    });
  });
});
