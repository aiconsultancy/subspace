import { screen, waitFor, within } from "@testing-library/react";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { failNext } from "@/mocks/state.ts";
import { findFavourites } from "@/test/favourites.ts";
import { holdNextRequest, holdReads } from "@/test/hold-request.ts";
import { server } from "@/test/msw-server.ts";
import {
  openPages,
  pageTitles,
  pick,
  showChildPages,
} from "@/test/page-tree.ts";

import type { UserEvent } from "@testing-library/user-event";

const guide = "Billing questions: a guide for support";

async function openDrawer(user: UserEvent) {
  await user.click(screen.getByRole("button", { name: "New document" }));

  return screen.findByRole("dialog", { name: "New document" });
}

const create = (dialog: HTMLElement) =>
  within(dialog).getByRole("button", { name: "Create document" });

describe("a new document", () => {
  it("starts in the project on screen, with the title ready to type", async () => {
    const { user } = await openPages();
    const dialog = await openDrawer(user);

    expect(within(dialog).getByLabelText("Home")).toHaveDisplayValue(
      "WEB · Customer portal",
    );
    expect(within(dialog).getByLabelText("Title")).toHaveFocus();
    await expect(
      within(dialog).findByRole("option", { name: "Runbook" }),
    ).resolves.toBeInTheDocument();
    // A type that is no longer in use is not offered.
    expect(
      within(dialog).queryByRole("option", { name: "Handover" }),
    ).toBeNull();
    await expect(axe(dialog)).resolves.toHaveNoViolations();
  });

  it("opens without waiting for the favourites", async () => {
    const { user } = await openPages();

    await findFavourites();

    const dialog = await openDrawer(user);
    const release = holdReads("*/api/v1/me/document-favourites");

    await user.type(within(dialog).getByLabelText("Title"), "Late fees{Enter}");
    await expect(
      screen.findByRole("textbox", { name: "Markdown content" }),
    ).resolves.toBeVisible();
    release();
  });

  it("opens the new document ready to write, and is in the tree afterwards", async () => {
    const { user, router } = await openPages();
    const dialog = await openDrawer(user);

    await user.selectOptions(
      within(dialog).getByLabelText("Type"),
      await within(dialog).findByRole("option", { name: "Runbook" }),
    );
    await user.type(within(dialog).getByLabelText("Title"), "Late fees{Enter}");

    const text = await screen.findByRole("textbox", {
      name: "Markdown content",
    });

    await waitFor(() => {
      expect(text).toHaveFocus();
    });
    expect(router.state.location.pathname).toMatch(
      /^\/projects\/WEB\/documents\//u,
    );
    expect(router.state.location.search).toMatchObject({
      catalogueProject: "WEB",
    });
    await user.click(screen.getByRole("button", { name: "Close editor" }));
    await user.click(
      await screen.findByRole("link", { name: "Back to Documents" }),
    );
    await screen.findByRole("link", { name: "Late fees" });
    expect(pageTitles().at(-1)).toBe("Late fees");
  });

  it("can go to another project that the person may add to", async () => {
    const { user, router } = await openPages();
    const dialog = await openDrawer(user);

    await user.selectOptions(
      within(dialog).getByLabelText("Home"),
      "MOB · Mobile app",
    );
    await user.type(within(dialog).getByLabelText("Title"), "Trial notes");
    await user.click(create(dialog));
    await screen.findByRole("textbox", { name: "Markdown content" });

    expect(router.state.location.pathname).toMatch(
      /^\/projects\/MOB\/documents\//u,
    );
  });

  it("offers only the projects that the person may add to", async () => {
    const { user } = await openPages({
      project: "MOB",
      persona: "contributor",
    });

    const home = within(await openDrawer(user)).getByLabelText("Home");

    expect(
      within(home)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toStrictEqual(["MOB · Mobile app"]);
  });

  it("asks for a title, and shows what the API says about a field", async () => {
    const { user } = await openPages();
    const dialog = await openDrawer(user);
    const title = within(dialog).getByLabelText("Title");

    await user.click(create(dialog));
    expect(title).toHaveAccessibleDescription("Enter a title.");
    expect(title).toHaveFocus();

    server.use(
      http.post("*/api/v1/documents", () =>
        HttpResponse.json(
          {
            detail: "Refused.",
            errors: { title: ["Use 1 to 200 characters on one line."] },
          },
          { status: 400 },
        ),
      ),
    );
    await user.type(title, "Late fees");
    await user.click(create(dialog));
    await waitFor(() => {
      expect(title).toHaveAccessibleDescription(
        "Use 1 to 200 characters on one line.",
      );
    });
  });

  it("stays open while it is created, and then opens the document", async () => {
    const { user } = await openPages();
    const dialog = await openDrawer(user);

    await user.type(within(dialog).getByLabelText("Title"), "Late fees");

    const held = holdNextRequest("*/api/v1/documents");

    await user.click(create(dialog));
    await within(dialog).findByRole("button", { name: "Creating…" });
    await user.keyboard("{Escape}");
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(dialog).toBeInTheDocument();
    held.release();
    await expect(
      screen.findByRole("textbox", { name: "Markdown content" }),
    ).resolves.toBeVisible();
  });

  it("keeps what was typed when it can't be created, and asks before it is lost", async () => {
    const { user } = await openPages();
    const dialog = await openDrawer(user);

    await user.type(within(dialog).getByLabelText("Title"), "Late fees");
    failNext({ status: 403, path: "/api/v1/documents", method: "POST" });
    await user.click(create(dialog));
    await expect(
      within(dialog).findByText("You do not have permission to do that."),
    ).resolves.toBeVisible();
    await user.keyboard("{Escape}");

    expect(
      within(dialog).getByText(
        "Discard this document? What you entered is lost.",
      ),
    ).toBeVisible();
    expect(within(dialog).getByLabelText("Title")).toHaveValue("Late fees");
  });
});

describe("a new child page", () => {
  it("goes under its page, whose child pages then show", async () => {
    const { user } = await openPages();

    await showChildPages(user, guide);
    await pick(user, "Refunds and credit notes", "New child page");

    const dialog = await screen.findByRole("dialog", {
      name: "New child page",
    });

    expect(dialog).toHaveTextContent("Under Refunds and credit notes");
    // The page above gives a child page its home.
    expect(within(dialog).queryByLabelText("Home")).toBeNull();
    await user.type(within(dialog).getByLabelText("Title"), "Late fees{Enter}");
    await screen.findByRole("textbox", { name: "Markdown content" });
    await user.click(screen.getByRole("button", { name: "Close editor" }));

    const trail = await screen.findByRole("navigation", { name: "Breadcrumb" });

    expect(trail).toHaveTextContent(
      `WEB · Customer portal/${guide}/Refunds and credit notes/Late fees`,
    );
    await user.click(screen.getByRole("link", { name: "Back to Documents" }));
    await expect(
      screen.findByRole("link", { name: "Late fees" }),
    ).resolves.toBeVisible();
  });

  it("gives the focus back to its page when it is cancelled", async () => {
    const { user } = await openPages();

    await pick(user, guide, "New child page");
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "Cancel",
      }),
    );

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: `Actions for ${guide}` }),
      ).toHaveFocus();
    });
  });
});
