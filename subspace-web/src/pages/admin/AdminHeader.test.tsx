import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { http, HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import { trainingFleet } from "@/mocks/fixtures/fleets.ts";
import { call } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

import type { Me } from "@/integrations/identity/types.ts";

/** A row's links as name and address, and the one marked as this page. */
async function row(name: string) {
  const links = within(
    await screen.findByRole("navigation", { name }),
  ).getAllByRole("link");

  return {
    links: links.map((link) => [link.textContent, link.getAttribute("href")]),
    current: links
      .filter((link) => link.getAttribute("aria-current") === "page")
      .map((link) => link.textContent),
  };
}

const adminTabs = [
  ["People", "/admin/people"],
  ["Initiatives", "/admin/access"],
  ["Fleets", "/admin/fleet-access"],
  ["Organisation", "/admin/document-types"],
];

describe("the administration tabs", () => {
  it.each([
    ["/admin/people", "People"],
    ["/admin/access", "Initiatives"],
    ["/admin/document-types", "Organisation"],
  ])("on %s marks %s, without the fleet row", async (path, current) => {
    const { container } = await renderApp(path);

    await expect(row("Admin")).resolves.toStrictEqual({
      links: adminTabs,
      current: [current],
    });
    expect(screen.queryByRole("navigation", { name: "Fleets" })).toBeNull();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("keeps the chosen fleet between Fleet access and Fleet activity", async () => {
    const user = userEvent.setup();
    const { router } = await renderApp("/admin/fleet-access");

    await user.selectOptions(
      await screen.findByRole("combobox", { name: "Fleet" }),
      trainingFleet.id,
    );
    await waitFor(async () => {
      await expect(row("Fleets")).resolves.toStrictEqual({
        links: [
          ["Fleet access", `/admin/fleet-access?fleet=${trainingFleet.id}`],
          [
            "Fleet activity",
            `/admin/fleet-activity?fleet=${trainingFleet.id}&outcome=failed`,
          ],
        ],
        current: ["Fleet access"],
      });
    });
    await user.click(screen.getByRole("link", { name: "Fleet activity" }));
    await screen.findByRole("heading", { level: 1, name: "Fleet activity" });

    expect(router.state.location.search).toMatchObject({
      fleet: trainingFleet.id,
    });

    // The Fleets tab goes back to the same fleet, not the first one.
    const admin = await row("Admin");

    expect(admin.current).toStrictEqual(["Fleets"]);
    expect(admin.links).toContainEqual([
      "Fleets",
      `/admin/fleet-access?fleet=${trainingFleet.id}`,
    ]);
    expect((await row("Fleets")).current).toStrictEqual(["Fleet activity"]);
  });

  it.each(["contributor", "viewer"] as const)(
    "shows a %s only Fleets",
    async (persona) => {
      const { container } = await renderApp("/admin/fleet-access", { persona });

      await expect(row("Admin")).resolves.toStrictEqual({
        links: [["Fleets", "/admin/fleet-access"]],
        current: ["Fleets"],
      });
      expect(screen.queryByRole("link", { name: "Fleet activity" })).toBeNull();
      await expect(axe(container)).resolves.toHaveNoViolations();
    },
  );

  it("opens Fleet activity from Fleets when the API has no fleet access", async () => {
    const { body: me } = await call<Me>("/me");

    server.use(
      http.get("*/api/v1/me", () => HttpResponse.json({ ...me, features: [] })),
    );
    await renderApp("/admin/people");

    const { links } = await row("Admin");

    expect(links).toContainEqual([
      "Fleets",
      "/admin/fleet-activity?outcome=failed",
    ]);
  });

  it("has no Admin link for someone with no page to open", async () => {
    const { body: me } = await call<Me>("/me");

    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json({ ...me, isAdmin: false, features: [] }),
      ),
    );
    await renderApp("/issues/mine");

    const menu = within(
      await screen.findByRole("navigation", { name: "Main menu" }),
    );

    expect(menu.getByRole("link", { name: "Projects" })).toBeInTheDocument();
    expect(menu.queryByRole("link", { name: /^Admin/u })).toBeNull();
  });
});
