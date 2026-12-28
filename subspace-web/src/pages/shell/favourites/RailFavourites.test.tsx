import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it, vi } from "vitest";

import { webDocumentIds } from "@/mocks/fixtures/web/ids.ts";
import { replace } from "@/mocks/handlers/documents-store.ts";
import { failNext } from "@/mocks/state.ts";
import {
  findFavourites,
  savedFavourites,
  shownFavourites,
} from "@/test/favourites.ts";
import { holdReads } from "@/test/hold-request.ts";
import { renderApp } from "@/test/render.tsx";

const billing = "How billing fits together";
const launch = "Launch guide for teams that move to the new platform";
const mobile = "Mobile release plan";

/** Opens a page without documents and finds the favourites in the menu. */
async function openMenu() {
  const app = await renderApp("/issues/mine");
  const favourites = await findFavourites();

  return { ...app, favourites, user: userEvent.setup() };
}

type Menu = Awaited<ReturnType<typeof openMenu>>;

const reorder = (title: string) =>
  screen.getByRole("button", { name: `Reorder ${title}` });

async function pick({ user }: Menu, title: string, item: string) {
  await user.click(reorder(title));
  await user.click(await screen.findByRole("menuitem", { name: item }));
}

/** Drags a row by its link and drops it at this height. */
function drag(link: HTMLElement, clientY: number) {
  const dataTransfer = { setData: vi.fn<DataTransfer["setData"]>() };

  for (const type of ["dragstart", "dragover", "drop", "dragend"]) {
    const event = new MouseEvent(type, {
      bubbles: true,
      cancelable: true,
      clientY,
    });

    // The tests' DOM has no drag events.
    fireEvent(link, Object.assign(event, { dataTransfer }));
  }

  return dataTransfer;
}

describe("the favourites in the main menu", () => {
  it("show on every page, in the person's order, and open their documents", async () => {
    const { container, favourites, user, router } = await openMenu();

    expect(shownFavourites()).toStrictEqual([billing, launch, mobile]);
    await expect(axe(container)).resolves.toHaveNoViolations();
    await user.click(favourites.getByRole("link", { name: mobile }));
    expect(router.state.location.pathname).toMatch(
      /^\/projects\/MOB\/documents\//u,
    );
    await waitFor(() => {
      expect(
        favourites.getByRole("link", { name: mobile, current: "page" }),
      ).toBeVisible();
    });
  });

  it("are not there without any", async () => {
    await renderApp("/issues/mine", { persona: "contributor" });
    await screen.findByRole("list", { name: "Your initiatives" });
    expect(screen.queryByText("Favourites")).toBeNull();
  });

  it("leave out one that the person can no longer read, and mark an archived one", async () => {
    replace(webDocumentIds.supportGuide, {
      archivedAt: "2026-12-01T09:00:00Z",
    });
    await renderApp("/issues/mine", { persona: "viewer" });
    await findFavourites();
    expect(shownFavourites()).toStrictEqual([
      "Billing questions: a guide for support Archived",
    ]);
    // The only one has nowhere to go.
    expect(
      screen.queryByRole("button", { name: /^Reorder Billing/u }),
    ).toBeNull();
  });

  it("come with what is below them, so that nothing moves", async () => {
    const release = holdReads("*/api/v1/me/document-favourites");

    await renderApp("/issues/mine");
    await screen.findByRole("link", { name: "Project evidence" });
    expect(screen.queryByRole("list", { name: "Your initiatives" })).toBeNull();
    release();
    await findFavourites();
    expect(
      screen.getByRole("list", { name: "Your initiatives" }),
    ).toBeVisible();
  });

  it("wait for Channels above them, so that a click finds its row", async () => {
    const release = holdReads("*/api/v1/me/fleets");

    await renderApp("/documents?project=WEB");
    // The star knows, so the favourites have answered.
    await screen.findByRole("button", {
      name: `Favourite ${billing}`,
      pressed: true,
    });
    expect(shownFavourites()).toStrictEqual([]);
    release();
    await findFavourites();
    expect(screen.getByRole("link", { name: /^Channels/u })).toBeVisible();
  });

  it("do not keep the rest of the menu waiting when they fail", async () => {
    failNext({ status: 503, path: "/document-favourites", method: "GET" });
    await renderApp("/issues/mine");
    await expect(
      screen.findByRole("list", { name: "Your initiatives" }),
    ).resolves.toBeVisible();
    // They come later, once a try works.
    expect(shownFavourites()).toStrictEqual([]);
    await findFavourites();
  });

  it("are only icons in a collapsed menu", async () => {
    const { user, favourites } = await openMenu();

    await user.click(screen.getByRole("button", { name: "Collapse menu" }));
    expect(favourites.getByRole("link", { name: mobile })).toHaveAttribute(
      "title",
      mobile,
    );
    expect(favourites.queryByRole("button")).toBeNull();
  });
});

describe("the order of the favourites", () => {
  it("changes from the menu of a row, and is kept", async () => {
    const menu = await openMenu();

    await menu.user.click(reorder(billing));
    await expect(
      screen.findByRole("menuitem", { name: "Move up" }),
    ).resolves.toHaveAttribute("aria-disabled", "true");
    await menu.user.keyboard("{Escape}");
    await pick(menu, mobile, "Move up");
    expect(shownFavourites()).toStrictEqual([billing, mobile, launch]);
    await screen.findByText(`“${mobile}” moved up.`);
    await pick(menu, billing, "Move down");
    await screen.findByText(`“${billing}” moved down.`);
    await expect(savedFavourites()).resolves.toStrictEqual([
      mobile,
      billing,
      launch,
    ]);
    await waitFor(() => {
      expect(reorder(billing)).toHaveFocus();
    });
  });

  it("goes back when the move is refused, which a toast explains", async () => {
    const menu = await openMenu();

    failNext({ status: 503, path: "/document-favourites", method: "PUT" });
    await pick(menu, billing, "Move down");
    await screen.findByText(
      `“${billing}” was not moved. Subspace is briefly unavailable. Try again in a moment.`,
    );
    expect(shownFavourites()).toStrictEqual([billing, launch, mobile]);
    await waitFor(() => {
      expect(reorder(billing)).toHaveFocus();
    });
  });

  it("changes when a favourite is dropped between two others, or after the last", async () => {
    const { favourites } = await openMenu();
    const rows = favourites.getAllByRole("listitem");

    // The rows are 30 px high, from the top of the page down.
    for (const [index, row] of rows.entries())
      vi.spyOn(row, "getBoundingClientRect").mockReturnValue(
        new DOMRect(0, index * 30, 200, 30),
      );

    drag(favourites.getByRole("link", { name: mobile }), 40);
    await waitFor(() => {
      expect(shownFavourites()).toStrictEqual([billing, mobile, launch]);
    });

    // Beside its own place, nothing moves.
    drag(favourites.getByRole("link", { name: billing }), 10);
    drag(favourites.getByRole("link", { name: billing }), 200);
    await waitFor(async () => {
      await expect(savedFavourites()).resolves.toStrictEqual([
        mobile,
        launch,
        billing,
      ]);
    });
    expect(shownFavourites()).toStrictEqual([mobile, launch, billing]);
  });

  it("hands over nothing that a text box would write down", async () => {
    const { favourites } = await openMenu();
    const { setData } = drag(favourites.getByRole("link", { name: mobile }), 0);

    expect(setData.mock.calls.map(([type]) => type)).toStrictEqual([
      "application/x-subspace-favourite",
    ]);
  });
});
