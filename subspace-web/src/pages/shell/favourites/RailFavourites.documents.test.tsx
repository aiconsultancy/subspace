import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { webDocumentIds } from "@/mocks/fixtures/web/ids.ts";
import { replace } from "@/mocks/handlers/documents-store.ts";
import { click, openEditor } from "@/test/draft-editor.ts";
import { findFavourites, shownFavourites } from "@/test/favourites.ts";
import { renderLive } from "@/test/live-transport.ts";
import { openPages, pick } from "@/test/page-tree.ts";

const { billing } = webDocumentIds;
const title = "How billing fits together";
const renamed = "How billing works";

describe("a favourite whose document changes", () => {
  it("takes the title that someone else gives it", async () => {
    const { live } = await renderLive("/issues/mine");

    await findFavourites();
    replace(billing, { title: renamed });
    act(() => {
      live.documentChanged(billing);
    });
    await waitFor(() => {
      expect(shownFavourites()[0]).toBe(renamed);
    });
  });

  it("takes the title that the person publishes", async () => {
    await openEditor(`/projects/WEB/documents/${billing}`);
    await findFavourites();

    const field = screen.getByLabelText("Title");

    await userEvent.clear(field);
    await userEvent.type(field, renamed);
    await click("Save draft");
    await screen.findByText("Saved privately");
    await click("Publish revision");
    await waitFor(() => {
      expect(shownFavourites()[0]).toBe(renamed);
    });
  });

  it("is marked once the person archives it", async () => {
    const { user } = await openPages();

    await findFavourites();
    await pick(user, title, "Archive…");
    await click("Archive page");
    await waitFor(() => {
      expect(shownFavourites()[0]).toBe(`${title} Archived`);
    });
  });
});
