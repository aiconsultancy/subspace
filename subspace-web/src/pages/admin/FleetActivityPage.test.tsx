import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { renderApp } from "@/test/render.tsx";

describe("Fleet activity", () => {
  it("lists and filters repository checkout activity for the selected fleet", async () => {
    const user = userEvent.setup();
    const { container } = await renderApp("/admin/fleet-activity");
    await expect(
      screen.findByRole("list", { name: "Fleet events" }),
    ).resolves.toHaveTextContent("GitHub denied read access.");
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Outcome" }),
      "ready",
    );
    await expect(
      screen.findByText("No activity matches these filters."),
    ).resolves.toBeVisible();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });
});
