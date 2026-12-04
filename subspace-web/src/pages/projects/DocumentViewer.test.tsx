import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { renderApp } from "@/test/render.tsx";

describe("the project overview's document viewer", () => {
  it("shows the live documents as tiles", async () => {
    await renderApp("/projects/PLAT");

    const documents = await screen.findByRole("region", {
      name: "Documents 2",
    });

    expect(within(documents).getAllByRole("button")).toHaveLength(2);
    expect(
      within(documents).getByRole("button", {
        name: /^Platform API architecture,\s*Architecture · Revision 3$/u,
      }),
    ).toBeVisible();
    expect(
      within(documents).getByRole("button", {
        name: /^Release checklist,\s*Revision 1$/u,
      }),
    ).toBeVisible();
  });

  it("opens a document, moves with the arrow keys and closes", async () => {
    const user = userEvent.setup();
    const { container } = await renderApp("/projects/PLAT");

    const tile = await screen.findByRole("button", {
      name: /^Platform API architecture/u,
    });

    await user.click(tile);

    const viewer = screen.getByRole("dialog", {
      name: "Platform API architecture",
    });

    expect(
      within(viewer).getByRole("link", { name: "Open page" }),
    ).toHaveAttribute(
      "href",
      "/projects/PLAT/documents/00000000-0000-4000-8000-000000000901",
    );
    await expect(axe(container)).resolves.toHaveNoViolations();

    await user.keyboard("{ArrowRight}");

    await expect(
      screen.findByRole("dialog", { name: "Release checklist" }),
    ).resolves.toBeVisible();

    await user.click(within(viewer).getByRole("button", { name: "Close" }));

    // Focus goes back to the tile that opened the viewer.
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /^Platform API architecture/u }),
      ).toHaveFocus();
    });
  });

  it("shows the document's Markdown in the viewer", async () => {
    const user = userEvent.setup();

    await renderApp("/projects/PLAT");
    await user.click(
      await screen.findByRole("button", {
        name: /^Platform API architecture/u,
      }),
    );

    await expect(
      within(screen.getByRole("dialog")).findByRole("article", {
        name: "Platform API architecture",
      }),
    ).resolves.toHaveTextContent("Services");
  });
});
