import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import {
  sampleDocuments,
  sampleProjectDocument,
} from "@/mocks/fixtures/files-refs.ts";
import { problem } from "@/mocks/http.ts";
import { server } from "@/test/msw-server.ts";

import { renderContent } from "./content-test-render.tsx";
import { DocumentTiles } from "./DocumentTiles.tsx";

function serveDocuments() {
  server.use(
    http.get(
      "*/api/v1/projects/:project/documents/:documentId",
      ({ params }) => {
        const document = sampleProjectDocument(
          String(params["project"]),
          String(params["documentId"]),
        );

        return document === null
          ? problem(404, "Not found.")
          : HttpResponse.json(document);
      },
    ),
  );
}

describe("DocumentTiles", () => {
  it("opens a document's Markdown, with Open page, and says when one is empty", async () => {
    const user = userEvent.setup();

    serveDocuments();

    await renderContent(
      <DocumentTiles documents={sampleDocuments} label="Documents" />,
    );

    await user.click(screen.getByRole("button", { name: /^Session design,/u }));

    const dialog = screen.getByRole("dialog", { name: "Session design" });

    await expect(
      within(dialog).findByRole("article", { name: "Session design" }),
    ).resolves.toHaveTextContent("The API renews the session");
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
