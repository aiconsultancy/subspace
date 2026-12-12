import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http } from "msw";
import { describe, expect, it } from "vitest";

import { labels } from "@/mocks/fixtures/labels.ts";
import { people } from "@/mocks/fixtures/people.ts";
import { loaded } from "@/test/issues.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

describe("Issues address filters", () => {
  it("keeps both filter changes made before the first navigation settles", async () => {
    const user = userEvent.setup();
    const { router } = await renderApp("/issues?project=PLAT");

    await loaded("Live updates for the web app");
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
    expect(screen.getByRole("combobox", { name: "Owner" })).toHaveValue(
      filters.owner,
    );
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

  it("drops unknown and invalid Issues filter search values", async () => {
    const user = userEvent.setup();

    const { router } = await renderApp(
      "/issues?project=PLAT&priority=7&assignee=someone&owner=invalid&label=invalid&q=[]&type=other&hasEvidence=yes&extra=unknown",
    );

    await loaded("Live updates for the web app");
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
