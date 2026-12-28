import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { supportPageIds, webDocumentIds } from "@/mocks/fixtures/web/ids.ts";
import { projectDocuments } from "@/mocks/handlers/documents-store.ts";
import { changeAnswer, server } from "@/test/msw-server.ts";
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

  it("opens them in their own project, with the way back to where the person came from", async () => {
    await renderApp(
      `/projects/MOB/documents/${webDocumentIds.supportGuide}?catalogueProject=MOB`,
    );

    const link = await within(await findPanel()).findByRole("link", {
      name: /^Part-month charges/u,
    });

    await waitFor(() => {
      expect(link).toHaveAttribute(
        "href",
        `${pageOf(supportPageIds.partMonth)}?catalogueProject=MOB`,
      );
    });
  });

  it("opens them where the document is when the person can't open their project", async () => {
    await changeAnswer(`/documents/${webDocumentIds.supportGuide}`, () => ({
      home: { kind: "project", id: "payroll", name: "Payroll" },
    }));
    await renderApp(`/projects/MOB/documents/${webDocumentIds.supportGuide}`);

    const link = await within(await findPanel()).findByRole("link", {
      name: /^Part-month charges/u,
    });

    expect(link).toHaveAttribute(
      "href",
      `/projects/MOB/documents/${supportPageIds.partMonth}`,
    );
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

  it("opens a new one in its own project, and leads back to where the person came from", async () => {
    const { router } = await renderApp(
      `/projects/MOB/documents/${webDocumentIds.brief}?catalogueProject=MOB`,
    );

    const user = userEvent.setup();

    await user.click(
      within(await findPanel()).getByRole("button", { name: "New child page" }),
    );
    await user.type(
      within(await screen.findByRole("dialog")).getByLabelText("Title"),
      "Who asked{Enter}",
    );
    await screen.findByRole("textbox", { name: "Markdown content" });
    expect(router.state.location.pathname).toMatch(
      /^\/projects\/WEB\/documents\//u,
    );
    await user.click(screen.getByRole("button", { name: "Close editor" }));
    await expect(
      screen.findByRole("link", { name: "Back to Documents" }),
    ).resolves.toHaveAttribute("href", "/documents?project=MOB");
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

    const panel = within(await findPanel());

    await expect(
      panel.findByText("The child pages did not load."),
    ).resolves.toBeVisible();
    server.resetHandlers();
    await userEvent.click(panel.getByRole("button", { name: "Try again" }));
    await expect(
      panel.findByRole("link", { name: /^When to give a credit note/u }),
    ).resolves.toBeVisible();
  });
});
