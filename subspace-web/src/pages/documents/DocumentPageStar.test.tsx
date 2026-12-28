import { screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { webDocumentIds } from "@/mocks/fixtures/web/ids.ts";
import { principlesId } from "@/test/document-by-id.ts";
import { renderApp } from "@/test/render.tsx";

async function findStar(title: string) {
  const star = await screen.findByRole("button", {
    name: `Favourite ${title}`,
  });

  await waitFor(() => {
    expect(star).toBeEnabled();
  });

  return star;
}

describe("the star on a document's own page", () => {
  it("is there for someone who only reads it", async () => {
    await renderApp(`/projects/WEB/documents/${webDocumentIds.supportGuide}`, {
      persona: "viewer",
    });
    await expect(
      findStar("Billing questions: a guide for support"),
    ).resolves.toBePressed();
  });

  it("is there for a document that only an initiative holds", async () => {
    await renderApp(`/documents/${principlesId}`);
    await expect(findStar("Launch principles")).resolves.not.toBePressed();
  });
});
