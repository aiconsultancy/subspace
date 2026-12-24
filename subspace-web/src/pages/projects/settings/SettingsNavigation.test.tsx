import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { renderApp } from "@/test/render.tsx";

const path = "/projects/PLAT/settings";

describe("project settings navigation", () => {
  it("shows a direct role without exposing membership controls", async () => {
    await renderApp(path, { persona: "one-project", api: "accessContract" });
    const label = await screen.findByText("Your access");
    expect(label.parentElement).toHaveTextContent(
      "Contributor · Direct project grant",
    );
    expect(screen.queryByRole("link", { name: "Project access" })).toBeNull();

    const nav = within(
      screen.getByRole("navigation", { name: "Project settings sections" }),
    );

    expect(nav.queryByRole("link", { name: "Placement" })).toBeNull();
    expect(nav.getByRole("link", { name: "Workflow" })).toHaveAttribute(
      "href",
      path + "#workflow",
    );
  });

  it("explains an unavailable project without filtering the roster", async () => {
    await renderApp("/admin/people?project=missing", {
      persona: "project-admin",
      api: "accessContract",
    });
    await screen.findByText(
      "The requested project is unavailable. Showing all people.",
    );
    expect(
      screen.getByRole("combobox", { name: "Filter by project" }),
    ).toHaveValue("");
    expect(screen.getByRole("region", { name: "People table" })).toBeVisible();
  });

  it("opens the selected project roster and allows clearing the selection", async () => {
    const user = userEvent.setup();
    await renderApp(path + "#planning", {
      persona: "project-admin",
      api: "accessContract",
    });
    await user.click(
      await screen.findByRole("link", { name: "Project access" }),
    );
    await screen.findByRole("region", { name: "Members of Platform API" });
    const filter = screen.getByRole("combobox", { name: "Filter by project" });
    expect(filter).toHaveDisplayValue("Platform API (PLAT)");
    await user.selectOptions(filter, "");
    await screen.findByRole("region", { name: "People table" });
  });
});
