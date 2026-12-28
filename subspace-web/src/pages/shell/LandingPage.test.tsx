import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import {
  readLastProject,
  rememberProject,
} from "@/integrations/projects/selection.ts";
import { setPersona } from "@/mocks/state.ts";
import { renderApp } from "@/test/render.tsx";
import { server } from "@/test/msw-server.ts";

describe("contributor landing", () => {
  it("uses the only active project after losing access to the saved one", async () => {
    rememberProject("MOB");
    const { router } = await renderApp("/", { persona: "one-project" });

    await expect(
      screen.findByRole("heading", { name: "Platform API", level: 1 }),
    ).resolves.toBeVisible();
    expect(router.state.location.pathname).toBe("/projects/PLAT");
    expect(readLastProject()).toBe("MOB");
  });

  it("lists the current projects after an archived preference and saves a choice", async () => {
    const user = userEvent.setup();

    rememberProject("LEG");

    const { container, router } = await renderApp("/", {
      persona: "many-projects",
    });

    await screen.findByRole("heading", { name: "Choose a project" });
    const mobile = screen.getByRole("button", { name: "Mobile app MOB" });
    expect(
      within(screen.getByRole("main")).getAllByRole("button"),
    ).toStrictEqual([
      mobile,
      screen.getByRole("button", { name: "Platform API PLAT" }),
    ]);
    await expect(axe(container)).resolves.toHaveNoViolations();

    await user.click(mobile);
    await expect(
      screen.findByRole("heading", { name: "Mobile app", level: 1 }),
    ).resolves.toBeVisible();
    expect(readLastProject()).toBe("MOB");
    expect(router.state.location.state.automaticProjectLanding).toBeUndefined();

    await act(async () => router.navigate({ to: "/" }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/projects/MOB");
      expect(router.state.location.state.automaticProjectLanding).toBe(true);
    });
  });

  it("rechecks a choice before saving it", async () => {
    const user = userEvent.setup();

    await renderApp("/", { persona: "many-projects" });

    const mobile = await screen.findByRole("button", {
      name: "Mobile app MOB",
    });

    setPersona("one-project");
    await user.click(mobile);

    await expect(
      screen.findByRole("heading", { name: "Platform API", level: 1 }),
    ).resolves.toBeVisible();
    expect(readLastProject()).toBeNull();
  });

  it("opens Needs you for an empty project directory", async () => {
    server.use(
      http.get("*/api/v1/projects", () => HttpResponse.json({ items: [] })),
    );

    await renderApp("/", { persona: "one-project" });
    await expect(
      screen.findByRole("heading", { name: "Needs you", level: 1 }),
    ).resolves.toBeVisible();
  });

  it("honours a saved All projects choice", async () => {
    rememberProject("all");
    const user = userEvent.setup();
    await renderApp("/", { persona: "many-projects" });

    await expect(
      screen.findByRole("heading", { name: "Needs you", level: 1 }),
    ).resolves.toBeVisible();
    await user.click(
      within(screen.getByRole("banner")).getByRole("link", {
        name: "My issues",
      }),
    );
    await expect(
      screen.findByRole("combobox", { name: "Project" }),
    ).resolves.toHaveValue("all");
  });

  it("keeps an explicit project URL through waiting and a grant", async () => {
    const user = userEvent.setup();
    const target = "/projects/MOB?source=invite#summary";
    const { router } = await renderApp(target, { persona: "waiting" });
    const check = await screen.findByRole("button", { name: "Check again" });

    expect(router.state.location.search).toMatchObject({ returnUrl: target });
    setPersona("many-projects");
    await user.click(check);

    await expect(
      screen.findByRole("heading", { name: "Mobile app", level: 1 }),
    ).resolves.toBeVisible();
    expect(router.state.location.href).toBe(target);
    expect(readLastProject()).toBeNull();
  });

  it("checks the default landing again after access to an automatic project is lost", async () => {
    const user = userEvent.setup();

    const { router, services } = await renderApp("/", {
      persona: "one-project",
    });

    await screen.findByRole("heading", { name: "Platform API", level: 1 });
    act(() => {
      setPersona("waiting");
      services.live.announceAccessChanged();
    });
    const check = await screen.findByRole("button", { name: "Check again" });

    expect(router.state.location.search).not.toHaveProperty("returnUrl");
    setPersona("many-projects");
    await user.click(check);

    await expect(
      screen.findByRole("heading", { name: "Choose a project", level: 1 }),
    ).resolves.toBeVisible();
  });
});
