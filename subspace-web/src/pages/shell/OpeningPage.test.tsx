import { render, screen } from "@testing-library/react";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { OpeningPage } from "./OpeningPage.tsx";

describe("the opening page", () => {
  it("says Subspace is opening while it loads", async () => {
    const { container } = render(<OpeningPage />);

    expect(screen.getByRole("status")).toHaveTextContent("Opening Subspace");
    expect(screen.getByRole("status")).toHaveAttribute("aria-busy", "true");
    await expect(axe(container)).resolves.toHaveNoViolations();
  });
});
