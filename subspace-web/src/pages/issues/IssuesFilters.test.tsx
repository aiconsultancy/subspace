import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { issueKeys } from "@/integrations/issues/keys.ts";
import { labels } from "@/mocks/fixtures/labels.ts";
import { people } from "@/mocks/fixtures/people.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

describe("Issues address filters", () => {
  it("keeps both filter changes made before the first navigation settles", async () => {
    const user = userEvent.setup();
    const { router } = await renderApp("/issues?project=PLAT");

    await screen.findByText("Live updates for the web app");
    await user.click(screen.getByRole("button", { name: "Filters" }));

    const priority = screen.getByRole("combobox", { name: "Priority" });
    const label = screen.getByRole("combobox", { name: "Label" });

    await within(label).findByRole("option", { name: "bug" });
    await act(async () => {
      fireEvent.change(priority, { target: { value: "2" } });
      expect(router.state.matches.at(-1)?.search).toHaveProperty(
        "priority",
        undefined,
      );
      fireEvent.change(label, { target: { value: labels.bug.id } });
    });

    await waitFor(() => {
      expect(router.state.location.search).toMatchObject({
        priority: 2,
        label: labels.bug.id,
      });
      expect(priority).toHaveDisplayValue("High");
      expect(label).toHaveDisplayValue("bug");
    });
    expect(router.history.canGoBack()).toBe(false);
  });

  it("restores every applied filter from an Issues address on a fresh load", async () => {
    const user = userEvent.setup();

    const filters = {
      q: "live updates",
      type: "issue",
      hasEvidence: "true",
      priority: "2",
      assignee: "me",
      owner: people.rui.id,
      label: labels.bug.id,
    };

    const requests: Record<string, string>[] = [];

    server.use(
      http.get("*/api/v1/issues", ({ request }) => {
        requests.push(Object.fromEntries(new URL(request.url).searchParams));
      }),
    );

    await renderApp(
      `/issues?${new URLSearchParams({ project: "PLAT", ...filters })}`,
    );
    await user.click(
      await screen.findByRole("button", { name: /^Filters\s*6$/u }),
    );

    expect(
      screen.getByRole("searchbox", { name: "Search issues" }),
    ).toHaveValue(filters.q);
    expect(
      screen.getByRole("button", { name: "Remove Has evidence filter" }),
    ).toBeVisible();
    expect(
      screen.getByRole("combobox", { name: "Priority" }),
    ).toHaveDisplayValue("High");
    await expect(
      screen.findByRole("button", { name: "Owner Rui Barros" }),
    ).resolves.toBeVisible();
    await within(screen.getByRole("combobox", { name: "Label" })).findByRole(
      "option",
      { name: "bug", selected: true },
    );
    expect(requests).toContainEqual({
      ...filters,
      project: "PLAT",
      order: "priority",
      limit: "200",
    });
  });

  it("canonicalises named people, sentinels and duplicate values in a shared link", async () => {
    const assignee = [people.rui.id, people.perseus.id];
    const owner = [people.ada.id, "none"];

    const address = new URLSearchParams({
      project: "PLAT",
      assignee: JSON.stringify([...assignee, "invalid", people.rui.id]),
    });

    for (const value of [...owner, people.ada.id])
      address.append("owner", value);

    const { router } = await renderApp(`/issues?${address}`);

    await screen.findByText("Index issue titles and summaries");
    expect(router.state.matches.at(-1)?.search).toMatchObject({
      assignee,
      owner,
    });
  });

  it("keeps unavailable selections removable without displaying their IDs", async () => {
    const user = userEvent.setup();
    const unknown = "00000000-0000-4000-8000-000000000099";

    const { router } = await renderApp(
      `/issues?project=PLAT&assignee=${unknown}`,
    );

    await user.click(await screen.findByRole("button", { name: /^Filters/u }));

    const assignee = screen.getByRole("button", {
      name: "Assignee Selected person",
    });

    await user.click(assignee);
    await user.click(
      screen.getByRole("menuitemcheckbox", {
        name: "Selected person",
        checked: true,
      }),
    );
    await waitFor(() => {
      expect(router.state.location.search).not.toHaveProperty("assignee");
    });
    expect(assignee).toHaveAccessibleName("Assignee Anyone");
  });

  it("names a known agent from a bookmarked owner filter without offering other agents", async () => {
    const user = userEvent.setup();

    await renderApp(`/issues?project=PLAT&owner=${people.perseus.id}`);
    await user.click(await screen.findByRole("button", { name: /^Filters/u }));

    const owner = await screen.findByRole("button", {
      name: "Owner Perseus (agent)",
    });

    await user.click(owner);
    expect(
      screen.getByRole("menuitemcheckbox", {
        name: "Perseus (agent)",
        checked: true,
      }),
    ).toBeVisible();
    expect(
      screen.queryByRole("menuitemcheckbox", { name: "Lynx (agent)" }),
    ).not.toBeInTheDocument();
  });

  it("forgets a retained name when access is reset", async () => {
    const user = userEvent.setup();

    const { services, router } = await renderApp(
      `/issues?project=PLAT&owner=${people.noor.id}`,
    );

    await user.click(await screen.findByRole("button", { name: /^Filters/u }));

    const owner = await screen.findByRole("button", {
      name: "Owner Noor Haddad",
    });

    await user.selectOptions(
      screen.getByRole("combobox", { name: "Project" }),
      "MOB",
    );
    await waitFor(() => {
      expect(router.state.location.search).toHaveProperty("project", "MOB");
    });
    expect(owner).toHaveAccessibleName("Owner Noor Haddad");

    await act(() => {
      services.accessResets.run();
    });

    await expect(
      screen.findByRole("button", { name: "Owner Selected person" }),
    ).resolves.toBeVisible();
  });

  it("shows a bookmarked label during catalogue loading and after deletion", async () => {
    const user = userEvent.setup();
    const { promise, resolve } = Promise.withResolvers<void>();
    const reads: (string | null)[] = [];

    onTestFinished(() => {
      resolve();
    });

    server.use(
      http.get("*/api/v1/labels", async () => {
        await promise;
      }),
      http.get("*/api/v1/issues", ({ request }) => {
        reads.push(new URL(request.url).searchParams.get("label"));
      }),
    );

    const { router, services } = await renderApp(
      `/issues?project=PLAT&label=${labels.bug.id}`,
    );

    await user.click(
      await screen.findByRole("button", { name: /^Filters\s*1$/u }),
    );
    const label = screen.getByRole("combobox", { name: "Label" });

    expect(label).toHaveValue(labels.bug.id);
    expect(label).toHaveDisplayValue("Selected label");
    resolve();
    await within(label).findByRole("option", { name: "bug", selected: true });

    server.use(
      http.get("*/api/v1/labels", () =>
        HttpResponse.json({ items: [], nextCursor: null }),
      ),
    );
    await act(async () => {
      await services.queryClient.invalidateQueries({
        queryKey: issueKeys.labels,
      });
    });
    await waitFor(() => {
      expect(label).toHaveDisplayValue("Selected label");
    });
    expect(reads).toContain(labels.bug.id);
    expect(router.state.location.search).toHaveProperty("label", labels.bug.id);
    expect(
      screen.getByRole("button", { name: /^Filters\s*1$/u }),
    ).toBeVisible();
  });

  it("clears the filters and the search while the filters are closed", async () => {
    const user = userEvent.setup();

    const { router } = await renderApp(
      "/issues?project=PLAT&priority=2&q=stream",
    );

    await user.click(
      await screen.findByRole("button", { name: "Clear all filters" }),
    );

    expect(screen.getByRole("button", { name: "Filters" })).toHaveFocus();
    expect(
      screen.getByRole("searchbox", { name: "Search issues" }),
    ).toHaveValue("");
    expect(router.state.location.searchStr).toBe("?project=PLAT");
  });

  it("drops unknown and invalid Issues filter search values", async () => {
    const user = userEvent.setup();

    const { router } = await renderApp(
      "/issues?project=PLAT&priority=7&assignee=someone&owner=invalid&label=invalid&q=[]&type=other&hasEvidence=yes&extra=unknown",
    );

    await screen.findByText("Live updates for the web app");
    await user.click(screen.getByRole("button", { name: "Filters" }));
    expect(
      screen.getByRole("searchbox", { name: "Search issues" }),
    ).toHaveValue("");
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Priority" }),
      "High",
    );
    expect(
      Object.fromEntries(new URLSearchParams(router.state.location.searchStr)),
    ).toStrictEqual({
      project: "PLAT",
      priority: "2",
    });
  });
});

describe("clearing issue filters", () => {
  it.each([
    [
      "Issues",
      "/issues?project=PLAT",
      "?project=PLAT",
      "Live updates for the web app",
    ],
    [
      "My issues",
      "/issues/mine?tab=assigned",
      "?tab=assigned",
      "Refresh open lists when a watched project changes",
    ],
  ])("cancels a queued search on %s", async (_page, path, address, row) => {
    const user = userEvent.setup();
    const reads: (string | null)[] = [];

    server.use(
      http.get("*/api/v1/issues", ({ request }) => {
        reads.push(new URL(request.url).searchParams.get("q"));
      }),
    );

    const { router } = await renderApp(path);
    await screen.findByText(row);

    const search = await screen.findByRole("searchbox", {
      name: "Search issues",
    });

    await user.click(screen.getByRole("button", { name: "Filters" }));
    await user.type(search, "queue{Enter}");
    await waitFor(() => {
      expect(reads.at(-1)).toBe("queue");
      expect(screen.queryByText(row, { exact: true })).not.toBeInTheDocument();
    });

    const beforeClear = reads.length;
    const clear = screen.getByRole("button", { name: "Clear filters" });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    try {
      fireEvent.change(search, { target: { value: "queued draft" } });
      expect(search).toHaveValue("queued draft");
      fireEvent.click(clear);
      expect(search).toHaveValue("");
      await act(async () => vi.advanceTimersByTimeAsync(300));
    } finally {
      vi.useRealTimers();
    }

    await waitFor(() => {
      expect(router.state.location.searchStr).toBe(address);
      expect(search).toHaveValue("");
    });
    await screen.findByText(row);
    // The unfiltered query may be served from the cache.
    expect(reads.slice(beforeClear).every((q) => q === null)).toBe(true);
  });
});
