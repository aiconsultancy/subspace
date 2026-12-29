import { screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { renderApp } from "@/test/render.tsx";

describe("shared project settings links", () => {
  it.each([
    ["general", "details"],
    ["documents", "approvals"],
    ["workflow", "workflow"],
    ["repositories", "repositories"],
    ["access", "access"],
    ["archive", "archive"],
  ])("opens %s at the matching panel", async (section, hash) => {
    const { router } = await renderApp(
      `/projects/PLAT/settings/${section}?view=shared`,
      {
        persona: "project-admin",
        api: "accessContract",
      },
    );

    await screen.findByRole("navigation", {
      name: "Project settings sections",
    });
    expect(router.state.location.href).toBe(
      `/projects/PLAT/settings?view=shared#${hash}`,
    );
    await waitFor(() => {
      expect(document.querySelector(`#${hash}`)).toBeInTheDocument();
    });
  });

  it.each(["unknown", "general/extra", "constructor"])(
    "leaves %s unmatched",
    async (section) => {
      await renderApp(`/projects/PLAT/settings/${section}`);
      await expect(
        screen.findByRole("heading", { name: "This page does not exist" }),
      ).resolves.toBeVisible();
    },
  );
});
