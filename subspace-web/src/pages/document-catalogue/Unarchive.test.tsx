import { screen, waitFor, within } from "@testing-library/react";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { supportPageIds, webId } from "@/mocks/fixtures/web/ids.ts";
import { replace } from "@/mocks/handlers/documents-store.ts";
import { failNext } from "@/mocks/state.ts";
import { openPages, pageTitles } from "@/test/page-tree.ts";

import type { UserEvent } from "@testing-library/user-event";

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

async function unarchive(user: UserEvent, title: string) {
  await user.click(
    await screen.findByRole("button", { name: `Unarchive ${title}` }),
  );
}

describe("unarchiving a page", () => {
  it("puts it back under its page, shows it there and says so", async () => {
    archived(refundsId);

    const { user } = await openPages();

    await unarchive(user, refunds);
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

    await unarchive(user, creditNotes);
    await expectToast(
      `“${creditNotes}” unarchived. The page it was under is still archived, so it went to the end of the top level.`,
    );
    expect(pageTitles().at(-1)).toBe(creditNotes);
    expect(pageTitles("Other documents")).toHaveLength(1);
  });

  it("says that a page from the top is back there", async () => {
    archived(webId("document", 101));

    const { user } = await openPages();

    await unarchive(user, brief);
    await expectToast(`“${brief}” unarchived. It is back at the top level.`);
    expect(pageTitles()[0]).toBe(brief);
  });

  it("moves the focus to the next row, and from the last one to the page", async () => {
    archived(refundsId, creditNotesId);

    const { user } = await openPages();

    await unarchive(user, refunds);
    await waitFor(() => {
      expect(
        within(section()).getByRole("link", {
          name: new RegExp(`^${creditNotes}`, "u"),
        }),
      ).toHaveFocus();
    });
    await unarchive(user, creditNotes);
    await waitFor(() => {
      expect(screen.getByRole("main")).toHaveFocus();
    });
  });

  it("leaves the page archived and says why when it is refused", async () => {
    archived(refundsId);

    const { user } = await openPages();

    failNext({ status: 403, path: "/api/v1/documents/", method: "POST" });
    await unarchive(user, refunds);
    await expectToast(
      `“${refunds}” was not unarchived. You do not have permission to do that.`,
    );
    await expect(findOthers()).resolves.toHaveTextContent(refunds);
  });

  it("shows where the page is when someone else unarchived it first", async () => {
    archived(refundsId);

    const { user } = await openPages();

    await findOthers();
    replace(refundsId, { archivedAt: null });
    await unarchive(user, refunds);
    await expectToast(`“${refunds}” unarchived. It is back under “${guide}”.`);
    expect(screen.queryByRole("list", { name: "Other documents" })).toBeNull();
  });

  it("is offered for a search match, which stays in the list", async () => {
    archived(refundsId);

    const { user } = await openPages({ search: "&q=refunds" });

    await unarchive(user, refunds);
    await expectToast(`“${refunds}” unarchived. It is back under “${guide}”.`);
    expect(screen.getByRole("list", { name: "Documents" })).toHaveTextContent(
      refunds,
    );
    expect(
      screen.queryByRole("button", { name: `Unarchive ${refunds}` }),
    ).toBeNull();
  });

  it("follows the document's own home, whichever project shows it", async () => {
    replace(webId("document", 101), {
      archivedAt: "2026-12-01T09:00:00Z",
      linkedProjectKeys: ["MOB", "PLAT"],
    });

    const { user } = await openPages({ project: "PLAT" });

    await expect(findOthers()).resolves.toHaveTextContent(
      /Customer portal brief.*WEB · Customer portal · Archived/u,
    );
    await expect(axe(section())).resolves.toHaveNoViolations();
    await unarchive(user, brief);
    await expectToast(`“${brief}” unarchived. It is back at the top level.`);
    expect(section()).not.toHaveTextContent("Customer portal · Archived");
  });

  it("is not offered to the lead of another project that shows it", async () => {
    replace(webId("document", 101), {
      archivedAt: "2026-12-01T09:00:00Z",
      linkedProjectKeys: ["MOB"],
    });
    await openPages({ project: "MOB", persona: "contributor" });
    await expect(findOthers()).resolves.toHaveTextContent(brief);
    expect(
      within(section()).queryByRole("button", { name: /^Unarchive/u }),
    ).toBeNull();
  });

  it("is not offered to someone who may not archive", async () => {
    archived(refundsId);
    await openPages({ persona: "contributor" });
    await expect(findOthers()).resolves.toHaveTextContent(refunds);
    expect(
      within(section()).queryByRole("button", { name: /^Unarchive/u }),
    ).toBeNull();
  });
});
