import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { FoldingGroup } from "./FoldingGroup.tsx";

describe("FoldingGroup", () => {
  it("does not mount children when closed and mounts them when opened", async () => {
    const user = userEvent.setup();

    const { container } = render(
      <FoldingGroup label="Completed" initiallyOpen={false}>
        <p>Completed item</p>
      </FoldingGroup>,
    );

    const toggle = screen.getByRole("button", { name: "Completed" });

    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Completed item")).toBeNull();
    await expect(axe(container)).resolves.toHaveNoViolations();

    await user.click(toggle);

    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Completed item")).toBeVisible();
  });

  it("unmounts children again when closed and keeps aria-controls valid", async () => {
    const user = userEvent.setup();

    const { container } = render(
      <FoldingGroup label="In progress" initiallyOpen>
        <p>Active item</p>
      </FoldingGroup>,
    );

    const toggle = screen.getByRole("button", { name: "In progress" });
    const controlsId = toggle.getAttribute("aria-controls");

    expect(controlsId).not.toBeNull();
    expect(screen.getByText("Active item")).toBeVisible();

    await user.click(toggle);

    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Active item")).toBeNull();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });
});
