import { screen, within } from "@testing-library/react";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { projectDocuments } from "@/mocks/fixtures/documents.ts";
import { server } from "@/test/msw-server.ts";
import { openMenu, openPages, showChildPages } from "@/test/page-tree.ts";

describe("what a person may do with the pages", () => {
  it("offers everything to the project's lead", async () => {
    const { user } = await openPages({
      project: "MOB",
      persona: "contributor",
    });

    const menu = await openMenu(user, "Mobile release plan");

    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toStrictEqual([
      "New child page",
      "Move under…",
      "Move up",
      "Move down",
      "Archive…",
    ]);
    await expect(axe(menu)).resolves.toHaveNoViolations();
  });

  it("offers no sixth level, and says why", async () => {
    const { user } = await openPages();

    await showChildPages(
      user,
      "Billing questions: a guide for support",
      "Part-month charges",
      "How the sum is worked out",
      "What the invoice says when a customer changes plan twice in the same month",
    );

    const deepest = await openMenu(user, "The same words in Portuguese");

    expect(
      within(deepest).getByRole("menuitem", {
        name: "New child page Five levels is the most",
      }),
    ).toHaveAttribute("aria-disabled", "true");
  });

  it("offers only moves to someone who can save but does not lead the project", async () => {
    const { user } = await openPages({ persona: "contributor" });
    const menu = await openMenu(user, "Customer portal brief");

    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toStrictEqual(["Move under…", "Move up", "Move down"]);
    expect(screen.queryByRole("button", { name: "New document" })).toBeNull();
  });

  it("shows no actions to a viewer", async () => {
    await openPages({ persona: "viewer" });

    expect(screen.queryByRole("button", { name: /^Actions for/u })).toBeNull();
    expect(screen.queryByRole("button", { name: "New document" })).toBeNull();
  });

  it("turns off a move past the end only at the ends of the whole list", async () => {
    server.use(
      http.get("*/api/v1/documents", () =>
        HttpResponse.json({
          items: projectDocuments
            .slice(0, 2)
            .map((item) => ({ ...item, childCount: 0 })),
          nextCursor: "20",
          totalCount: 21,
        }),
      ),
    );

    const { user } = await openPages({ project: "PLAT" });
    const first = await openMenu(user, "Platform API architecture");

    expect(
      within(first).getByRole("menuitem", { name: "Move up" }),
    ).toHaveAttribute("aria-disabled", "true");
    await user.keyboard("{Escape}");

    const last = await openMenu(user, "Release checklist");

    expect(
      within(last).getByRole("menuitem", { name: "Move down" }),
    ).not.toHaveAttribute("aria-disabled");
  });
});
