import { screen } from "@testing-library/react";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { renderWithRouter } from "@/test/router.tsx";

import { PagePlaceholder } from "./PagePlaceholder.tsx";

describe("PagePlaceholder", () => {
  it("says the page is coming", async () => {
    const { container } = await renderWithRouter(
      <PagePlaceholder title="Example" description="An example page." />,
    );

    expect(screen.getByText("Coming soon")).toBeVisible();
    expect(screen.getByText("This page is not built yet.")).toBeVisible();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });
});
