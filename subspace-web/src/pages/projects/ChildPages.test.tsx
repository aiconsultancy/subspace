import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { supportPageIds, webDocumentIds } from "@/mocks/fixtures/web/ids.ts";
import { projectDocuments } from "@/mocks/handlers/documents-store.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

const pageOf = (id: string) => `/projects/WEB/documents/${id}`;

const findPanel = async () =>
  screen.findByRole("region", { name: /^Child pages/u });

/** Waits until the document shows, with the person's rights known. */
const findDocument = async (name: string) =>
  screen.findByRole("article", { name });

describe("a document's child pages", () => {
  it("lists them in their order with their own number of child pages, below the text", async () => {
    const { container } = await renderApp(
      `${pageOf(webDocumentIds.supportGuide)}?catalogueProject=WEB`,
    );

    const panel = await findPanel();
    const links = await within(panel).findAllByRole("link");

    expect(links.map((link) => link.textContent)).toStrictEqual([
      "Part-month charges1 child page · Runbook · Revision 2",
      "Refunds and credit notes2 child pages · Revision 2",
      "Receipts that do not arriveRunbook · Revision 1",
    ]);
    expect(links[0]).toHaveAttribute(
      "href",
      `${pageOf(supportPageIds.partMonth)}?catalogueProject=WEB`,
    );
    expect(
      within(panel).getByRole("heading", {
        name: /^Child pages ?3$/u,
        level: 2,
      }),
    ).toBeVisible();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("adds one, and opens it ready to write", async () => {
    await renderApp(pageOf(webDocumentIds.brief));
    const user = userEvent.setup();
    const panel = await findPanel();

    expect(within(panel).getByText("No child pages yet.")).toBeVisible();
    await user.click(
      within(panel).getByRole("button", { name: "New child page" }),
    );

    const dialog = await screen.findByRole("dialog", {
      name: "New child page",
    });

    await user.type(within(dialog).getByLabelText("Title"), "Who asked{Enter}");

    const text = await screen.findByRole("textbox", {
      name: "Markdown content",
    });

    await waitFor(() => {
      expect(text).toHaveFocus();
    });
    expect(
      projectDocuments.find(({ title }) => title === "Who asked")?.parentId,
    ).toBe(webDocumentIds.brief);
  });

  it("does not show without child pages or the right to add one", async () => {
    await renderApp(pageOf(webDocumentIds.brief), { persona: "contributor" });
    await findDocument("Customer portal brief");

    // The editor's button shows that the person's rights are known.
    await screen.findByRole("button", { name: "Edit document" });
    expect(screen.queryByRole("region", { name: /^Child pages/u })).toBeNull();
  });

  it("lists them without a way to add one for someone who may not", async () => {
    await renderApp(pageOf(supportPageIds.refunds), { persona: "viewer" });

    const panel = await findPanel();

    await within(panel).findByRole("link", {
      name: /^When to give a credit note/u,
    });
    expect(within(panel).queryByRole("button")).toBeNull();
  });

  it("does not offer a sixth level", async () => {
    await renderApp(pageOf(supportPageIds.portuguese));
    await findDocument("The same words in Portuguese");
    await screen.findByRole("button", { name: "Edit document" });

    expect(screen.queryByRole("region", { name: /^Child pages/u })).toBeNull();
  });

  it("says when they do not load", async () => {
    server.use(
      http.get("*/api/v1/documents", () =>
        HttpResponse.json({ detail: "Refused." }, { status: 403 }),
      ),
    );
    await renderApp(pageOf(supportPageIds.refunds));

    await expect(
      within(await findPanel()).findByRole("alert"),
    ).resolves.toHaveTextContent("The child pages did not load.");
  });
});

describe("the path above a document's title", () => {
  it("leads from the home through each page above, and keeps the way back to Documents", async () => {
    await renderApp(`${pageOf(supportPageIds.sum)}?catalogueProject=WEB`);

    const trail = await screen.findByRole("navigation", { name: "Breadcrumb" });

    expect(
      within(trail)
        .getAllByRole("link")
        .map((link) => [link.textContent, link.getAttribute("href")]),
    ).toStrictEqual([
      ["WEB · Customer portal", "/projects/WEB"],
      [
        "Billing questions: a guide for support",
        `${pageOf(webDocumentIds.supportGuide)}?catalogueProject=WEB`,
      ],
      [
        "Part-month charges",
        `${pageOf(supportPageIds.partMonth)}?catalogueProject=WEB`,
      ],
    ]);
    expect(
      within(trail).getByText("How the sum is worked out"),
    ).toHaveAttribute("aria-current", "page");
  });
});
