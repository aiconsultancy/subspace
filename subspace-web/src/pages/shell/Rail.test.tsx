import { screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { renderApp } from "@/test/render.tsx";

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
});
