import { act, screen, waitFor, within } from "@testing-library/react";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { webDocumentIds } from "@/mocks/fixtures/web/ids.ts";
import { changeAnswer, server } from "@/test/msw-server.ts";
import {
  openPages,
  pageTitles,
  pick,
  showChildPages,
} from "@/test/page-tree.ts";
import { renderApp } from "@/test/render.tsx";

const guide = "Billing questions: a guide for support";
const top = ["Customer portal brief", "How billing fits together", guide];

describe("a project's page tree", () => {
  it("shows the pages at the top in their set order, and child pages when one is opened", async () => {
    const { user, container } = await openPages();

    expect(pageTitles()).toStrictEqual(top);

    const handbook = screen.getByRole("button", {
      name: `Child pages of ${guide}`,
      expanded: false,
    });

    await user.click(handbook);
    await screen.findByRole("list", { name: `Child pages of ${guide}` });
    expect(pageTitles()).toStrictEqual([
      ...top,
      "Part-month charges",
      "Refunds and credit notes",
      "Receipts that do not arrive",
    ]);
    await expect(axe(container)).resolves.toHaveNoViolations();

    await user.click(handbook);
    expect(pageTitles()).toStrictEqual(top);
  });

  it("offers to open only a page that has child pages, and says whether it is open", async () => {
    const { user } = await openPages();
    const name = `Child pages of ${guide}`;

    expect(
      screen.queryByRole("button", { name: /^Child pages of How/u }),
    ).toBeNull();
    expect(screen.getByRole("button", { name, expanded: false })).toBeVisible();
    await showChildPages(user, guide);
    expect(screen.getByRole("button", { name, expanded: true })).toBeVisible();
  });

  it("gives each page its level, type, revision and a link that leads back", async () => {
    const { user } = await openPages();

    await showChildPages(
      user,
      guide,
      "Part-month charges",
      "How the sum is worked out",
      "What the invoice says when a customer changes plan twice in the same month",
    );

    const levels = [
      guide,
      "Part-month charges",
      "How the sum is worked out",
      "What the invoice says when a customer changes plan twice in the same month",
      "The same words in Portuguese",
    ].map((name) =>
      screen
        .getByRole("link", { name })
        .closest("li")
        ?.getAttribute("aria-level"),
    );

    expect(levels).toStrictEqual(["1", "2", "3", "4", "5"]);
    expect(screen.getByText("Runbook · Revision 2")).toBeVisible();
    expect(screen.getByRole("link", { name: guide })).toHaveAttribute(
      "href",
      `/projects/WEB/documents/${webDocumentIds.supportGuide}?catalogueProject=WEB&revision=1`,
    );
  });

  it("opens and closes a page from the keyboard, and keeps it open after reading a document", async () => {
    const { user, router } = await openPages();

    screen.getByRole("button", { name: `Child pages of ${guide}` }).focus();
    await user.keyboard("{Enter}");
    await user.click(
      await screen.findByRole("link", { name: "Receipts that do not arrive" }),
    );
    await screen.findByRole("heading", {
      name: "Receipts that do not arrive",
      level: 1,
    });
    act(() => {
      router.history.back();
    });

    await expect(
      screen.findByRole("link", { name: "Receipts that do not arrive" }),
    ).resolves.toBeVisible();
  });

  it("takes the arrow from a page whose last child page has gone", async () => {
    const { user } = await openPages();
    const page = "Part-month charges";
    const child = "How the sum is worked out";
    const arrow = { name: `Child pages of ${page}` };

    await showChildPages(user, guide, page);
    await pick(user, child, "Archive…");
    await user.click(await screen.findByRole("radio", { name: /^Archive/u }));
    await user.click(screen.getByRole("button", { name: "Archive page" }));
    await waitFor(() => {
      expect(screen.queryByRole("button", arrow)).toBeNull();
    });
    expect(screen.getByRole("link", { name: page })).toBeVisible();
  });

  it("shows the whole tree at an address from when it had pages of its own", async () => {
    await renderApp("/documents?project=WEB&cursor=20");
    await screen.findByRole("list", { name: "Documents" });

    expect(pageTitles()).toStrictEqual(top);
    expect(
      screen.queryByRole("navigation", { name: "Document pages" }),
    ).toBeNull();
    expect(screen.getByRole("link", { name: guide })).toHaveAttribute(
      "href",
      `/projects/WEB/documents/${webDocumentIds.supportGuide}?catalogueProject=WEB&revision=1`,
    );
  });

  it("says that a project has more pages than it shows", async () => {
    await changeAnswer<{ nextCursor: string | null }>(
      "/documents",
      (answer) => ({ ...answer, nextCursor: "again" }),
    );
    await openPages();

    expect(
      screen.getByText("Only the first 2,000 pages are shown."),
    ).toBeVisible();
  });

  it("lists search matches flat, from every level", async () => {
    const { user } = await openPages();

    await user.type(
      screen.getByRole("searchbox", { name: "Search documents" }),
      "sum is{Enter}",
    );
    await screen.findByRole("link", { name: /^How the sum/u });

    const list = screen.getByRole("list", { name: "Documents" });

    expect(within(list).getAllByRole("link")).toHaveLength(1);
    expect(
      within(list).queryByRole("button", { name: /^(?:Actions|Child pages)/u }),
    ).toBeNull();
  });

  it("invites the first document when a project has none", async () => {
    server.use(
      http.get("*/api/v1/documents", () =>
        HttpResponse.json({ items: [], nextCursor: null, totalCount: 0 }),
      ),
    );
    await renderApp("/documents?project=WEB");

    await expect(screen.findByText("No documents yet")).resolves.toBeVisible();
    expect(screen.getByRole("button", { name: "New document" })).toBeVisible();
  });

  it("keeps archived documents, and those of other homes, in a list of their own", async () => {
    await openPages({ project: "PLAT" });

    expect(pageTitles()).not.toContain("Old onboarding notes");
    await expect(
      screen.findByRole("list", { name: "Other documents" }),
    ).resolves.toHaveTextContent("Old onboarding notes");
  });

  it("names the home of a document that belongs to another project", async () => {
    await openPages({ project: "MOB" });

    const others = await screen.findByRole("list", { name: "Other documents" });

    expect(others).toHaveTextContent(
      "Customer portal briefRevision 2 · WEB · Customer portal",
    );
  });

  it("says when the documents from elsewhere do not load, and reads them again", async () => {
    server.use(
      http.get("*/api/v1/document-references/project/*", () =>
        HttpResponse.json({ detail: "Refused." }, { status: 403 }),
      ),
    );

    const { user } = await openPages({ project: "MOB" });

    const section = within(
      await screen.findByRole("region", { name: "Other documents" }),
    );

    expect(
      section.getByText("The documents from elsewhere did not load."),
    ).toBeVisible();
    server.resetHandlers();
    await user.click(section.getByRole("button", { name: "Try again" }));
    await expect(
      section.findByRole("link", { name: /^Customer portal brief/u }),
    ).resolves.toBeVisible();
    expect(section.queryByRole("button", { name: "Try again" })).toBeNull();
  });
});
