import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { activeRailItem } from "@/pages/shell/rail-active.ts";
import { workPages } from "@/pages/shell/work-pages.ts";
import { call } from "@/test/mock-requests.ts";
import { renderApp } from "@/test/render.tsx";

import type { Me } from "@/integrations/identity/types.ts";

describe("the pages under Work", () => {
  it("are in the menu in the order of the list", async () => {
    const { body: me } = await call<Me>("/me");
    const titles = workPages(me).map(({ title }) => title);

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
});
