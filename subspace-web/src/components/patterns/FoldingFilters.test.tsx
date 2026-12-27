import { useState } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { FoldingFilters } from "./FoldingFilters.tsx";

function Example() {
  const [count, setCount] = useState(2);

  return (
    <FoldingFilters
      count={count}
      onClear={() => {
        setCount(0);
      }}
    >
      <button type="button">Assigned to me</button>
    </FoldingFilters>
  );
}

describe("FoldingFilters", () => {
  it("says how many filters are set, and what it opens", async () => {
    const user = userEvent.setup();
    const { container } = render(<Example />);
    const toggle = screen.getByRole("button", { name: /^Filters\s*2$/u });

    expect(toggle).toHaveAttribute("aria-expanded", "false");
    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");

    const filter = screen.getByRole("button", { name: "Assigned to me" });

    expect(filter.parentElement).toHaveAttribute(
      "id",
      toggle.getAttribute("aria-controls"),
    );
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("clears the filters without opening them, and keeps focus beside them", async () => {
    const user = userEvent.setup();

    render(<Example />);
    await user.click(screen.getByRole("button", { name: "Clear all filters" }));

    const toggle = screen.getByRole("button", { name: "Filters" });

    expect(toggle).toHaveFocus();
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.queryByRole("button", { name: "Clear all filters" }),
    ).not.toBeInTheDocument();
  });
});
