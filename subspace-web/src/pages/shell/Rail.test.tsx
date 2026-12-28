import { screen, waitFor, within } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import { renderLive } from "@/test/live-transport.ts";
import { call } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

import type { Me } from "@/integrations/identity/types.ts";

/** Answers every later read of the signed-in person with these changes. */
async function changeMe(change: Partial<Me>) {
  const { body: me } = await call<Me>("/me");

  server.use(
    http.get("*/api/v1/me", () => HttpResponse.json({ ...me, ...change })),
  );
}

async function menu() {
  return within(await screen.findByRole("navigation", { name: "Main menu" }));
}

describe("Admin in the main menu", () => {
  it.each([
    "/admin/people",
    "/admin/access",
    "/admin/fleet-access",
    "/admin/fleet-activity",
    "/admin/document-types",
  ])("is current on %s", async (path) => {
    await renderApp(path);
    await expect(
      (await menu()).findByRole("link", { name: /^Admin/u, current: "page" }),
    ).resolves.toHaveAttribute("href", "/admin/people");
  });

  it("is not the current page on a page the person may not open", async () => {
    await renderApp("/admin/people", { persona: "contributor" });
    await screen.findByRole("heading", { name: "You can’t see this page" });

    const admin = (await menu()).getByRole("link", { name: "Admin" });

    expect(admin).toHaveAttribute("href", "/admin/fleet-access");
    expect(admin).not.toHaveAttribute("aria-current");
  });

  it("drops the count of people waiting with the administrator role", async () => {
    const { live } = await renderLive("/issues/mine");
    const rail = await menu();

    await rail.findByRole("link", { name: /^Admin\s*2\s*awaiting access$/u });
    await changeMe({ isAdmin: false });
    live.accessChanged();
    await waitFor(() => {
      expect(rail.getByRole("link", { name: /^Admin/u })).toHaveAttribute(
        "href",
        "/admin/fleet-access",
      );
    });
    expect(rail.getByRole("link", { name: /^Admin/u })).toHaveAccessibleName(
      "Admin",
    );
  });
});
