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

    const summary = screen.getByText("Completed");

    expect(container.querySelector("details")).not.toHaveAttribute("open");
    expect(screen.queryByText("Completed item")).toBeNull();
    await expect(axe(container)).resolves.toHaveNoViolations();

    await user.click(summary);

    expect(container.querySelector("details")).toHaveAttribute("open");
    expect(screen.getByText("Completed item")).toBeVisible();
  });

  it("unmounts children again when closed", async () => {
    const user = userEvent.setup();

    const { container } = render(
      <FoldingGroup label="In progress" initiallyOpen>
        <p>Active item</p>
      </FoldingGroup>,
    );

    const summary = screen.getByText("In progress");

    expect(container.querySelector("details")).toHaveAttribute("open");
    expect(screen.getByText("Active item")).toBeVisible();

    await user.click(summary);

    expect(container.querySelector("details")).not.toHaveAttribute("open");
    expect(screen.queryByText("Active item")).toBeNull();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("follows changes to initiallyOpen when the view fold policy changes", () => {
    const { container, rerender } = render(
      <FoldingGroup label="Completed" initiallyOpen={false}>
        <p>Completed item</p>
      </FoldingGroup>,
    );

    expect(screen.queryByText("Completed item")).toBeNull();

    rerender(
      <FoldingGroup label="Completed" initiallyOpen>
        <p>Completed item</p>
      </FoldingGroup>,
    );

    expect(container.querySelector("details")).toHaveAttribute("open");
    expect(screen.getByText("Completed item")).toBeVisible();

    rerender(
      <FoldingGroup label="Completed" initiallyOpen={false}>
        <p>Completed item</p>
      </FoldingGroup>,
    );

    expect(container.querySelector("details")).not.toHaveAttribute("open");
    expect(screen.queryByText("Completed item")).toBeNull();
  });
});
