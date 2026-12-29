import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { initiativeIds } from "@/mocks/fixtures/people.ts";
import { projects } from "@/mocks/fixtures/projects.ts";
import { renderApp } from "@/test/render.tsx";

const platform = initiativeIds.platform;
const project = projects.find((item) => item.key === "PLAT")?.id;
const access = `/admin/access?initiative=${platform}&project=${project}`;

describe("shared administration links", () => {
  it("opens settings for the requested initiative", async () => {
    const { router } = await renderApp(
      `/admin/initiatives?initiative=${platform}`,
    );

    await screen.findByRole("textbox", { name: "Channels" });
    expect(
      screen.getByRole("heading", { name: "Platform launch", level: 1 }),
    ).toBeVisible();
    expect(router.state.location.search).toMatchObject({
      initiative: platform,
    });
  });

  it("opens the first initiative when the address has no selection", async () => {
    await renderApp("/admin/initiatives");
    await expect(
      screen.findByRole("button", {
        name: "Initiative settings",
        expanded: true,
      }),
    ).resolves.toBeVisible();
  });

  // The second address is where the first used to lead.
  it.each(["/admin/document-types", "/projects#document-types"])(
    "opens the organisation document types catalogue from %s",
    async (path) => {
      const { router } = await renderApp(path);
      await expect(
        screen.findByRole("button", { name: "Rename Architecture" }),
      ).resolves.toBeVisible();
      expect(router.state.location.pathname).toBe("/admin/document-types");
    },
  );

  it("keeps the old document types address for someone who cannot open Admin", async () => {
    const { router } = await renderApp("/projects#document-types", {
      persona: "contributor",
    });

    await expect(screen.findByText("Architecture")).resolves.toBeVisible();
    expect(router.state.location.pathname).toBe("/projects");
  });

  it("opens the document types for a viewer while Projects is open, and again once closed", async () => {
    const user = userEvent.setup();
    const { router } = await renderApp("/projects", { persona: "viewer" });

    const button = await screen.findByRole("button", {
      name: "Document types",
    });

    const follow = async () =>
      router.navigate({ to: "/projects", hash: "document-types" });

    await follow();
    await expect(screen.findByText("Architecture")).resolves.toBeVisible();
    expect(button).toHaveAttribute("aria-expanded", "true");
    await user.click(button);
    await waitFor(() => {
      expect(screen.queryByText("Architecture")).toBeNull();
    });
    await follow();
    await expect(screen.findByText("Architecture")).resolves.toBeVisible();
  });

  it("selects the verified project in People", async () => {
    const { router } = await renderApp(access, { persona: "project-admin" });

    const picker = await screen.findByRole("combobox", {
      name: "Filter by project",
    });

    expect(picker).toHaveDisplayValue("Platform API (PLAT)");
    expect(router.state.location.pathname).toBe("/admin/people");
    expect(router.state.location.search).toMatchObject({ project });
    expect(router.state.location.search.initiative).toBeUndefined();
  });

  it.each([
    [access, "admin", "Platform launch"],
    [
      `/admin/access?initiative=${initiativeIds.mobile}&project=${project}`,
      "project-admin",
      "Mobile client",
    ],
    [
      `/admin/access?initiative=${platform}&project=missing`,
      "project-admin",
      "Platform launch",
    ],
  ] as const)(
    "keeps initiative access for unavailable or mismatched projects on %s as %s",
    async (path, persona, name) => {
      const { router } = await renderApp(path, { persona });
      await screen.findByRole("region", { name: `Members of ${name}` });
      expect(router.state.location.pathname).toBe("/admin/access");
    },
  );

  it.each(["/admin/initiatives", "/admin/document-types", access])(
    "keeps the admin guard on %s",
    async (path) => {
      await renderApp(path, { persona: "contributor" });
      await expect(
        screen.findByRole("heading", { name: "You can’t see this page" }),
      ).resolves.toBeVisible();
    },
  );
});
