import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { sampleDocuments } from "@/mocks/fixtures/files-refs.ts";
import { changeAnswer } from "@/test/msw-server.ts";

import { renderContent } from "./content-test-render.tsx";
import { DocumentTiles } from "./DocumentTiles.tsx";

describe("DocumentTiles", () => {
  it("opens a document's Markdown, with Open page, and says when one is empty", async () => {
    const user = userEvent.setup();

    await changeAnswer(`/documents/${String(sampleDocuments[1]?.id)}`, () => ({
      content: "",
    }));
    await renderContent(
      <DocumentTiles documents={sampleDocuments} label="Documents" />,
    );

    await user.click(
      screen.getByRole("button", { name: /^Platform API architecture,/u }),
    );

    const dialog = screen.getByRole("dialog", {
      name: "Platform API architecture",
    });

    await expect(
      within(dialog).findByRole("article", {
        name: "Platform API architecture",
      }),
    ).resolves.toHaveTextContent("The API keeps its state in one database");
    expect(
      within(dialog).getByRole("link", { name: "Open page" }),
    ).toBeVisible();
    expect(
      within(dialog).queryByRole("button", { name: "Download" }),
    ).toBeNull();

    await user.keyboard("{ArrowRight}");

    await expect(
      screen.findByText("This document is empty."),
    ).resolves.toBeVisible();
  });
});
