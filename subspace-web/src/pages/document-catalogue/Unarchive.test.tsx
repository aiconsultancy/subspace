import { screen, waitFor, within } from "@testing-library/react";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { supportPageIds, webId } from "@/mocks/fixtures/web/ids.ts";
import { replace } from "@/mocks/handlers/document-pages-store.ts";
import { failNext } from "@/mocks/state.ts";
import { changeAnswer } from "@/test/msw-server.ts";
import { openMenu, openPages, pageTitles, pick } from "@/test/page-tree.ts";

import type { ProjectDocumentSummary } from "@/integrations/documents/types.ts";

const guide = "Billing questions: a guide for support";
const refunds = "Refunds and credit notes";
const brief = "Customer portal brief";
const creditNotes = "When to give a credit note";
const { refunds: refundsId, creditNotes: creditNotesId } = supportPageIds;

function archived(...ids: readonly string[]) {
  for (const id of ids) replace(id, { archivedAt: "2026-12-01T09:00:00Z" });
}

const section = () => screen.getByRole("region", { name: "Other documents" });

/** A toast is in the page, hidden, just before it shows. */
async function expectToast(text: string) {
  await waitFor(() => {
    expect(screen.getByText(text)).toBeVisible();
  });
}

const findOthers = async () =>
  screen.findByRole("list", { name: "Other documents" });

describe("unarchiving a page", () => {
  it("puts it back under its page, shows it there and says so", async () => {
    archived(refundsId);

    const { user } = await openPages();

    await pick(user, refunds, "Unarchive");
    await expectToast(`“${refunds}” unarchived. It is back under “${guide}”.`);

    const pages = await screen.findByRole("list", {
      name: `Child pages of ${guide}`,
    });

    await expect(
      within(pages).findByRole("link", { name: refunds }),
    ).resolves.toBeVisible();
    expect(screen.queryByRole("list", { name: "Other documents" })).toBeNull();
  });

  it("says that a page went to the top when the page above it is still archived", async () => {
    archived(refundsId, creditNotesId);

    const { user } = await openPages();

    await pick(user, creditNotes, "Unarchive");
    await expectToast(
      `“${creditNotes}” unarchived. The page it was under is still archived, so it went to the end of the top level.`,
    );
    expect(pageTitles().at(-1)).toBe(creditNotes);
    expect(pageTitles("Other documents")).toHaveLength(1);
  });

  it("says that a page from the top is back there", async () => {
    archived(webId("document", 101));

    const { user } = await openPages();

    await pick(user, brief, "Unarchive");
    await expectToast(`“${brief}” unarchived. It is back at the top level.`);
    expect(pageTitles()[0]).toBe(brief);
  });

  it("keeps the focus in the list, and moves on to the page after the last one", async () => {
    archived(refundsId, creditNotesId);

    const { user } = await openPages();

    await pick(user, refunds, "Unarchive");
    await waitFor(() => {
      expect(section()).toHaveFocus();
    });
    await pick(user, creditNotes, "Unarchive");
    await waitFor(() => {
      expect(screen.getByRole("main")).toHaveFocus();
    });
  });

  it("leaves the page archived and says why when it is refused", async () => {
    archived(refundsId);

    const { user } = await openPages();

    failNext({ status: 403, path: "/api/v1/documents/", method: "POST" });
    await pick(user, refunds, "Unarchive");
    await expectToast(
      `“${refunds}” was not unarchived. You do not have permission to do that.`,
    );
    await expect(findOthers()).resolves.toHaveTextContent(refunds);
  });

  it("shows where the page is when someone else unarchived it first", async () => {
    archived(refundsId);

    const { user } = await openPages();
    const menu = await openMenu(user, refunds);

    replace(refundsId, { archivedAt: null });
    await user.click(within(menu).getByRole("menuitem", { name: "Unarchive" }));
    await expectToast(`“${refunds}” unarchived. It is back under “${guide}”.`);
    expect(screen.queryByRole("list", { name: "Other documents" })).toBeNull();
  });

  it("is all that the row's menu offers", async () => {
    archived(refundsId);

    const { user } = await openPages();

    await findOthers();

    const menu = await openMenu(user, refunds);

    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toStrictEqual(["Unarchive"]);
    await expect(axe(section())).resolves.toHaveNoViolations();
  });

  it("is not offered for a document of another home", async () => {
    await changeAnswer<{ items: readonly ProjectDocumentSummary[] }>(
      "/document-references/project/PLAT",
      ({ items }) => ({
        items: items.map((item) => ({
          ...item,
          home: { kind: "initiative", id: "launch", name: "Platform launch" },
        })),
      }),
    );
    await openPages({ project: "PLAT" });
    await expect(findOthers()).resolves.toHaveTextContent(
      /Old onboarding notes.*Platform launch initiative · Archived/u,
    );
    expect(within(section()).queryByRole("button")).toBeNull();
  });

  it("is not offered to someone who may not archive", async () => {
    archived(refundsId);
    await openPages({ persona: "contributor" });
    await expect(findOthers()).resolves.toHaveTextContent(refunds);
    expect(within(section()).queryByRole("button")).toBeNull();
  });
});
