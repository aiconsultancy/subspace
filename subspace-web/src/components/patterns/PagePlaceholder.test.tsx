import { render, screen } from "@testing-library/react";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { PagePlaceholder } from "./PagePlaceholder.tsx";

describe("PagePlaceholder", () => {
  it("names its region after the page title", () => {
    render(
      <PagePlaceholder
        title="Projects"
        description="Every project you can see."
      />,
    );

    expect(
      screen.getByRole("region", { name: "Projects" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { level: 1, name: "Projects" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Every project you can see.")).toBeVisible();
  });

  it("has no accessibility violations", async () => {
    const { container } = render(
      <PagePlaceholder
        title="Projects"
        description="Every project you can see."
      />,
    );

    await expect(axe(container)).resolves.toHaveNoViolations();
  });
});
