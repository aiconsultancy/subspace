import { screen, within } from "@testing-library/react";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { labels } from "@/mocks/fixtures/labels.ts";
import { renderWithRouter } from "@/test/router.tsx";

import { Breadcrumbs } from "./Breadcrumbs.tsx";
import { LabelTag } from "./LabelTag.tsx";
import { ProjectKey } from "./ProjectKey.tsx";

describe("navigation", () => {
  it("links every crumb but the last", async () => {
    await renderWithRouter(
      <Breadcrumbs
        items={[
          { label: "Projects", to: "/projects" },
          { label: "Platform API", to: "/projects/PLAT" },
          { label: "Settings" },
        ]}
      />,
    );

    const trail = screen.getByRole("navigation", { name: "Breadcrumb" });

    expect(within(trail).getAllByRole("link")).toHaveLength(2);
    expect(within(trail).getByText("Settings")).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("links a project key to its project", async () => {
    await renderWithRouter(
      <ProjectKey projectKey="PLAT" name="Platform API" linked />,
    );

    expect(screen.getByRole("link")).toHaveAttribute("href", "/projects/PLAT");
  });
});

describe("accessibility", () => {
  it("has no violations", async () => {
    const { container } = await renderWithRouter(
      <main>
        <Breadcrumbs
          items={[
            { label: "Projects", to: "/projects" },
            { label: "Platform API" },
          ]}
        />
        <ProjectKey projectKey="PLAT" name="Platform API" linked />
        <LabelTag name={labels.bug.name} colour={labels.bug.color} />
      </main>,
    );

    await expect(axe(container)).resolves.toHaveNoViolations();
  });
});
