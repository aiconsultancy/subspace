import { screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { webDocumentIds } from "@/mocks/fixtures/web/ids.ts";
import { failNext } from "@/mocks/state.ts";
import {
  findFavourites,
  savedFavourites,
  shownFavourites,
} from "@/test/favourites.ts";
import { holdNextRequest, holdReads } from "@/test/hold-request.ts";
import { countRequests } from "@/test/live-transport.ts";
import { server } from "@/test/msw-server.ts";
import { goOffline } from "@/test/offline.ts";
import { openPages } from "@/test/page-tree.ts";

const path = "/document-favourites";
const brief = "Customer portal brief";
const billing = "How billing fits together";
const launch = "Launch guide for teams that move to the new platform";
const mobile = "Mobile release plan";

const star = async (title: string) => {
  const button = await screen.findByRole("button", {
    name: `Favourite ${title}`,
  });

  await waitFor(() => {
    expect(button).toBeEnabled();
  });

  return button;
};

describe("the star of a document", () => {
  it("adds it to the end of the person's menu, and takes it out again", async () => {
    const { user } = await openPages();
    const button = await star(brief);

    await findFavourites();
    expect(button).not.toBePressed();
    await expect(star(billing)).resolves.toBePressed();
    await user.click(button);
    expect(button).toBePressed();
    expect(shownFavourites()).toStrictEqual([billing, launch, mobile, brief]);
    await user.click(await star(billing));
    await waitFor(async () => {
      await expect(savedFavourites()).resolves.toStrictEqual([
        launch,
        mobile,
        brief,
      ]);
    });
    expect(shownFavourites()).toStrictEqual([launch, mobile, brief]);
  });

  it("takes the section out of the menu with the last one", async () => {
    const { user } = await openPages({ persona: "viewer" });
    const button = await star("Billing questions: a guide for support");

    await findFavourites();
    await user.click(button);
    expect(shownFavourites()).toStrictEqual([]);
    expect(screen.queryByText("Favourites")).toBeNull();
  });

  it("goes back when it is refused, which a toast explains on any page", async () => {
    const { user, router } = await openPages();
    const button = await star(brief);

    await findFavourites();

    const held = holdNextRequest(`*${path}/:id`, "put");

    failNext({ status: 503, path, method: "PUT" });
    await user.click(button);
    expect(shownFavourites()).toContain(brief);
    await router.navigate({ to: "/projects" });
    held.release();
    await screen.findByText(
      `“${brief}” was not added to your favourites. Subspace is briefly unavailable. Try again in a moment.`,
    );
    expect(shownFavourites()).toStrictEqual([billing, launch, mobile]);
  });

  it("goes back without a connection", async () => {
    const { user } = await openPages();
    const button = await star(billing);

    goOffline();
    await user.click(button);
    await screen.findByText(
      /^“How billing fits together” was not removed from your favourites\. Subspace could not reach the server/u,
    );
    expect(button).toBePressed();
  });

  it("ends as the person left it when it is pressed again at once", async () => {
    const { user } = await openPages();
    const button = await star(brief);
    const held = holdNextRequest(`*${path}/:id`, "put");

    const requests = countRequests(
      server.events,
      `/api/v1/me/document-favourites/${webDocumentIds.brief}`,
    );

    await user.click(button);
    await user.click(button);
    expect(button).not.toBePressed();
    // The second change waits for the first.
    expect(requests()).toBe(1);
    held.release();
    await waitFor(() => {
      expect(requests()).toBe(2);
    });
    await expect(savedFavourites()).resolves.not.toContain(brief);
    expect(button).not.toBePressed();
  });

  it("keeps its new state while the favourites are read again", async () => {
    const { user } = await openPages();
    const button = await star(brief);
    const release = holdReads(`*${path}`);

    const reads = countRequests(
      server.events,
      "/api/v1/me/document-favourites",
    );

    await user.click(button);
    await waitFor(() => {
      expect(reads()).toBe(1);
    });
    expect(button).toBePressed();
    release();
    await expect(savedFavourites()).resolves.toContain(brief);
  });

  it("is on an archived document too", async () => {
    await openPages({ project: "PLAT" });
    await expect(star("Old onboarding notes")).resolves.not.toBePressed();
  });
});
