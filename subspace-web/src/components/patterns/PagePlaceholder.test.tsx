import { screen } from "@testing-library/react";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { renderApp } from "@/test/render.tsx";

describe("PagePlaceholder", () => {
  it("puts the page title in the top bar and says the page is coming", async () => {
    const { container } = await renderApp("/projects");

    await expect(
      screen.findByRole("heading", { level: 1, name: "Projects" }),
    ).resolves.toBeVisible();
    expect(screen.getByText("Coming soon")).toBeVisible();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });
});
