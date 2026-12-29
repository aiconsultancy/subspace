import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/api/errors.ts";
import { renderApp } from "@/test/render.tsx";
import { createTestServices, idleTransport } from "@/test/services.ts";

import type { UpdateTransport } from "@/lib/live/transport.ts";

async function shellAt(path: string, persona = "admin" as const) {
  const rendered = await renderApp(path, { persona });

  await screen.findByRole("navigation", { name: "Main menu" });

  return rendered;
}

/** The account button and its panel, opened; the name is what is wrong, if anything. */
async function openAccount(name = "Account: Ada Kim") {
  const user = userEvent.setup();
  const button = await screen.findByRole("button", { name });

  await user.click(button);

  const panel = screen.getByRole("group", { name: "Account" });

  return { user, button, panel };
}

describe("the shell", () => {
  it("lists work, the person's initiatives and, for administrators, admin", async () => {
    await shellAt("/projects");

    const rail = screen.getByRole("navigation", { name: "Main menu" });

    expect(
      within(rail).getByRole("link", { name: "Projects" }),
    ).toHaveAttribute("aria-current", "page");
    expect(
      within(
        await within(rail).findByRole("list", { name: "Your initiatives" }),
      )
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toStrictEqual([
      "All initiatives",
      "Mobile client",
      "Payments",
      "Platform launch",
      "Research",
    ]);
    await expect(
      within(rail).findByText("awaiting access", { exact: false }),
    ).resolves.toBeInTheDocument();
    expect(
      within(rail)
        .getAllByRole("link")
        .filter((link) => link.getAttribute("href")?.startsWith("/admin"))
        .map((link) => link.textContent),
    ).toStrictEqual(["Admin2 awaiting access"]);
  });

  it("lists the Work links in order and marks only Project evidence current", async () => {
    const { container } = await shellAt("/project-evidence?project=PLAT");
    const work = within(screen.getByRole("list", { name: "Work" }));

    const inbox = await work.findByRole("link", {
      name: /^Inbox\s*11\s*unread$/u,
    });

    const channels = await work.findByRole("link", {
      name: /^Channels\s*7\s*requests$/u,
    });

    const current = await work.findByRole("link", {
      name: "Project evidence",
      current: "page",
    });

    expect(
      work
        .getAllByRole("link")
        .slice(2)
        .map((link) => link.textContent),
    ).toStrictEqual([
      "My issues",
      "Issues",
      "Trackers",
      "Decisions",
      "Projects",
      "Documents",
      "Project evidence",
    ]);
    expect(work.getAllByRole("link").slice(0, 2)).toStrictEqual([
      inbox,
      channels,
    ]);
    expect(work.getAllByRole("link", { current: "page" })).toStrictEqual([
      current,
    ]);
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("takes someone who is not an administrator from Admin to Fleet access", async () => {
    await renderApp("/issues/mine", { persona: "contributor" });

    const rail = await screen.findByRole("navigation", { name: "Main menu" });

    await expect(
      within(rail).findByRole("link", { name: "Admin" }),
    ).resolves.toHaveAttribute("href", "/admin/fleet-access");
    expect(
      within(rail).getByRole("link", { name: "My issues" }),
    ).toHaveAttribute("aria-current", "page");
  });

  it("says when live updates are on, and leaves the account button unmarked", async () => {
    const live: UpdateTransport = {
      open: async (request) => {
        request.onEvent({ event: "ready", data: "null", id: null });
        await idleTransport.open(request);
      },
    };

    await renderApp("/issues/mine", {
      services: createTestServices({ transport: live }),
    });

    const { button, panel } = await openAccount();

    await expect(
      within(panel).findByText("Live updates on"),
    ).resolves.toBeVisible();
    expect(button).toHaveAccessibleName("Account: Ada Kim");
    expect(button.querySelector("svg")).toBeNull();
  });

  it("marks the account button while live updates are paused", async () => {
    const paused: UpdateTransport = {
      open: async () => {
        throw new ApiError({
          kind: "unavailable",
          status: 503,
          problem: null,
          correlationId: null,
        });
      },
    };

    const { container } = await renderApp("/issues/mine", {
      services: createTestServices({ transport: paused }),
    });

    // The button says so before anyone opens the menu.
    const { button, panel } = await openAccount(
      "Account: Ada Kim. Live updates paused",
    );

    expect(button).toHaveAttribute("title", "Live updates paused");
    expect(button.querySelector("svg")).toBeInTheDocument();
    expect(within(panel).getByText("Live updates paused")).toBeVisible();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("sends someone waiting for access to the waiting page", async () => {
    const { router } = await renderApp("/issues/mine", { persona: "waiting" });

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/awaiting-access");
    });
  });

  it("opens the account menu, and Escape closes it back to its button", async () => {
    await shellAt("/issues/mine");

    const { user, button, panel } = await openAccount();

    expect(panel).toHaveTextContent("Ada Kimada.kim@example.testAdministrator");
    expect(button).toHaveAttribute("aria-expanded", "true");

    await user.keyboard("{Escape}");

    expect(panel).not.toBeVisible();
    expect(button).toHaveFocus();
  });

  it("switches the theme and remembers it", async () => {
    await shellAt("/issues/mine");

    const { user, panel } = await openAccount();
    const toggle = within(panel).getByRole("switch", { name: "Dark mode" });

    expect(toggle).toBeChecked();
    await user.click(toggle);

    expect(toggle).not.toBeChecked();
    expect(globalThis.localStorage.getItem("subspace.theme")).toBe("light");
    expect(document.documentElement).not.toHaveClass("dark");
  });

  it("skips to the page content", async () => {
    const user = userEvent.setup();

    await shellAt("/issues/mine");
    await user.click(screen.getByRole("link", { name: "Skip to content" }));

    expect(screen.getByRole("main")).toHaveFocus();
  });

  it("signs out, forgets access-scoped data and goes to sign in", async () => {
    const { router, services } = await shellAt("/decisions");
    const reset = vi.fn<() => void>();

    services.accessResets.register(reset);

    const { user, panel } = await openAccount();

    await user.click(within(panel).getByRole("button", { name: "Sign out" }));

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/sign-in");
    });
    expect(reset).toHaveBeenCalledWith();
    expect(services.auth.isSignedIn()).toBe(false);
  });

  it("has no accessibility violations", async () => {
    const { container } = await shellAt("/issues/mine");

    await screen.findByText("awaiting access", { exact: false });
    await expect(axe(container)).resolves.toHaveNoViolations();
  });
});
