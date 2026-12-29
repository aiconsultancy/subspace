import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { activeRailItem } from "@/pages/shell/rail-active.ts";
import { workPages } from "@/pages/shell/work-pages.ts";
import { call } from "@/test/mock-requests.ts";
import { renderApp } from "@/test/render.tsx";

import type { Me } from "@/integrations/identity/types.ts";

describe("the pages of the menu", () => {
  it("are in the menu in the order of the list", async () => {
    const { body: me } = await call<Me>("/me");

    // The logo links to Needs you.
    const [, ...titles] = workPages(me).map(({ title }) => title);

    await renderApp("/issues/mine");

    const menu = await screen.findByRole("list", { name: "Work" });

    await waitFor(() => {
      expect(
        within(menu)
          .getAllByRole("link")
          // A count follows some of the names.
          .map((link) => /^\D+?(?=\d|$)/u.exec(link.textContent)?.[0]),
      ).toStrictEqual(titles);
    });
  });

  it("are each current at their own address", async () => {
    const { body: me } = await call<Me>("/me");
    const pages = workPages(me);

    expect(pages.map(({ to }) => activeRailItem(to, {}))).toStrictEqual(
      pages.map(({ id }) => id),
    );
  });

  it("keeps an issue's return project out of the global links", async () => {
    await renderApp("/issues/MOB-1?project=PLAT&q=live");
    const menu = within(await screen.findByRole("list", { name: "Work" }));

    expect(menu.getByRole("link", { name: "Issues" })).toHaveAttribute(
      "href",
      "/issues",
    );
    expect(menu.getByRole("link", { name: "Trackers" })).toHaveAttribute(
      "href",
      "/trackers",
    );
  });

  it("keep the project between Issues and Trackers", async () => {
    await renderApp("/issues?project=MOB");

    const menu = within(await screen.findByRole("list", { name: "Work" }));
    const link = (name: string) => menu.getByRole("link", { name });

    expect(link("Issues")).toHaveAttribute("href", "/issues?project=MOB");
    expect(link("Trackers")).toHaveAttribute("href", "/trackers?project=MOB");
    expect(link("Decisions")).toHaveAttribute("href", "/decisions");
  });
});
