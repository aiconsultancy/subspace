import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, describe, expect, it } from "vitest";

import { failNext } from "@/mocks/state.ts";
import { renderApp } from "@/test/render.tsx";
import {
  chosenRow,
  loadSearch,
  openSearch,
  searchGroups,
  searchRows,
} from "@/test/search.ts";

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
  beforeAll(async () => loadSearch("/issues/PLAT-31"), 60_000);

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

    await user.click(screen.getByRole("button", { name: "Projects" }));
    expect(searchRows("Actions")).toStrictEqual([]);
    await user.click(screen.getByRole("button", { name: "All" }));
    expect(searchGroups()).toStrictEqual(["Go to", "Actions"]);
    await user.type(input, "issue");
    await screen.findByRole("option", { name: /PLAT-2$/u });
    // Which records come first is up to the sample data.
    expect(searchGroups().slice(-2)).toStrictEqual(["Go to", "Actions"]);
    await user.clear(input);
    await user.type(input, "NEW");
    // A document that would come first, were it not for the action.
    await screen.findByRole("option", { name: /the new platform/u });
    expect(searchGroups()[0]).toBe("Actions");
  });
});

describe("the arrow keys in search", () => {
  it("choose each action in turn", async () => {
    // The arrow keys scroll to the row, which jsdom cannot do.
    Element.prototype.scrollIntoView = () => undefined;
    await renderApp("/issues/mine");

    const { user } = await openSearch();

    await user.keyboard("{ArrowUp}");
    expect(chosenRow()).toHaveTextContent(/^Give access/u);
    await user.keyboard("{ArrowUp}");
    expect(chosenRow()).toHaveTextContent(/^New issue$/u);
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

  it.each([
    ["an issue", "mob-3", "Mobile", /^MOB/u],
    ["a decision", "D-00009-MOB", "Mobile", /^MOB/u],
    ["a document", "web-doc-1", "Customer portal", /^WEB/u],
  ])(
    "starts in the project of %s whose key is typed",
    async (_, key, name, project) => {
      await renderApp("/decisions?project=PLAT");

      const { user, input } = await openSearch();

      await user.type(input, key);
      expect(searchGroups()[0]).toBe("Open");
      expect(searchRows("Actions")).toStrictEqual([
        expect.stringMatching(new RegExp(`^New issue${name}`, "u")),
      ]);
      await user.click(screen.getByRole("option", { name: /^New issue/u }));

      const drawer = within(
        await screen.findByRole("dialog", { name: "New issue" }),
      );

      expect(
        drawer.getByRole("combobox", { name: "Project" }),
      ).toHaveDisplayValue(project);
    },
  );

  it("is not offered in a chosen project the person can only read", async () => {
    await renderApp("/issues/mine", { persona: "owner" });

    const { user } = await openSearch();
    const projects = screen.getByRole("combobox", { name: "Search project" });

    await user.selectOptions(projects, "MOB");
    expect(searchRows("Actions")).toStrictEqual(["New issue"]);
    await user.selectOptions(projects, "WEB");
    expect(searchRows("Actions")).toStrictEqual([]);
  });

  it("is not offered for a key in a project the person cannot edit", async () => {
    await renderApp("/issues/mine", { persona: "one-project" });

    const { user, input } = await openSearch();

    await user.type(input, "PLAT-3");
    expect(searchRows("Actions")).toHaveLength(1);
    await user.clear(input);
    await user.type(input, "WEB-3");
    expect(searchRows("Open")).toHaveLength(1);
    expect(searchRows("Actions")).toStrictEqual([]);
  });

  it.each([
    ["/issues/MOB-3", /^MOB/u],
    ["/inbox?project=mob", /^MOB/u],
    ["/decisions/D-00009-MOB", /^MOB/u],
    ["/documents/WEB-DOC-1", /^WEB/u],
  ])("starts in the project of the page at %s", async (path, project) => {
    await renderApp(path);

    const drawer = await newIssue(await openSearch());

    expect(
      drawer.getByRole("combobox", { name: "Project" }),
    ).toHaveDisplayValue(project);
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

    // Only another page closes it, not a new filter on this one.
    await act(async () => router.navigate({ href: "/decisions?project=MOB" }));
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

  it("links to the new issue when a draft keeps the person on the page", async () => {
    const { router } = await renderApp("/issues/PLAT-31");

    const user = userEvent.setup();

    const panel = within(
      await screen.findByRole("complementary", { name: "Properties" }),
    );

    failNext({ status: 503, path: "/issues/PLAT-31", method: "PATCH" });
    await user.click(panel.getByRole("button", { name: "Edit priority" }));
    await user.selectOptions(
      panel.getByRole("combobox", { name: "Priority" }),
      "Low",
    );
    await panel.findByRole("alert");

    const drawer = await newIssue(await openSearch());

    await user.type(
      drawer.getByRole("textbox", { name: "Title" }),
      "Check the notes",
    );
    await user.type(
      drawer.getByRole("textbox", { name: "Summary" }),
      "Read them once more.",
    );
    await user.click(drawer.getByRole("button", { name: "Create issue" }));
    await user.click(
      await screen.findByRole("button", { name: "Keep editing" }),
    );

    await waitFor(() => {
      expect(searchButton()).toHaveFocus();
    });

    const notices = within(
      await screen.findByRole("region", { name: /^Notifications/u }),
    );

    const link = await notices.findByRole("link", { name: /^PLAT-\d+$/u });

    expect(router.state.location.pathname).toBe("/issues/PLAT-31");
    act(() => {
      link.focus();
    });
    await user.keyboard("{Enter}");
    await user.click(await screen.findByRole("button", { name: "Discard" }));
    await screen.findByRole("heading", { level: 1, name: link.textContent });
    await waitFor(() => {
      expect(link).not.toBeInTheDocument();
    });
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

  it("gives focus back to the control the person was on", async () => {
    await renderApp("/admin/people");

    const user = userEvent.setup();
    const control = await screen.findByRole("button", { name: "Export" });

    // It takes focus only once the people are there.
    await waitFor(() => {
      expect(control).toBeEnabled();
    });
    act(() => {
      control.focus();
    });
    await user.keyboard("{Control>}k{/Control}");
    await user.type(
      await screen.findByRole("combobox", { name: /Search issues/u }),
      "give{Enter}",
    );
    await screen.findByRole("dialog", { name: "Give access" });
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(control).toHaveFocus();
    });
  });
});
