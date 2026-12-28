import { screen, waitFor, within } from "@testing-library/react";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { supportPages } from "@/mocks/fixtures/web/support-guide.ts";
import { webDocumentIds, webId } from "@/mocks/fixtures/web/ids.ts";
import { projectDocuments } from "@/mocks/handlers/documents-store.ts";
import { failNext } from "@/mocks/state.ts";
import { panelNamed } from "@/test/linked-documents.ts";
import {
  openPages,
  pageTitles,
  pick,
  showChildPages,
} from "@/test/page-tree.ts";

import type { UserEvent } from "@testing-library/user-event";

const guide = "Billing questions: a guide for support";
const brief = "Customer portal brief";
const billing = "How billing fits together";

async function ask(user: UserEvent, title: string) {
  await pick(user, title, "Archive…");

  const dialog = await screen.findByRole("alertdialog", {
    name: `Archive “${title}”?`,
  });

  return {
    dialog,
    confirm: within(dialog).getByRole("button", { name: "Archive page" }),
  };
}

describe("archiving a page", () => {
  it("asks once for a page without child pages, and moves it to Other documents", async () => {
    const { user } = await openPages();
    const { dialog, confirm } = await ask(user, brief);

    expect(within(dialog).queryByRole("radio")).toBeNull();
    await expect(axe(dialog)).resolves.toHaveNoViolations();
    await user.click(confirm);
    await expect(
      screen.findByRole("list", { name: "Other documents" }),
    ).resolves.toHaveTextContent(brief);
    expect(pageTitles()).toStrictEqual([billing, guide]);
    expect(screen.getByText(`“${brief}” archived.`)).toBeInTheDocument();
  });

  it("shows the page as archived on an issue that links to it and was open before", async () => {
    const { user, router } = await openPages();

    const linked = async () => {
      const panel = await panelNamed(/^Documents\s*1$/u);

      return panel.getByRole("listitem");
    };

    router.history.push("/issues/WEB-10");
    await expect(linked()).resolves.not.toHaveTextContent("Archived");
    router.history.push("/documents?project=WEB");

    const { confirm } = await ask(user, brief);

    await user.click(confirm);
    await screen.findByRole("list", { name: "Other documents" });
    router.history.push("/issues/WEB-10");
    await waitFor(async () => {
      await expect(linked()).resolves.toHaveTextContent("Archived");
    });
  });

  it("asks what happens to the pages below, and moves them up unless told otherwise", async () => {
    const { user } = await openPages();

    await showChildPages(user, guide);

    const { dialog, confirm } = await ask(user, "Refunds and credit notes");

    await within(dialog).findByText(
      "It has 2 pages below it. What should happen to them?",
    );

    const up = within(dialog).getByRole("radio", {
      name: "Move them up a level",
    });

    expect(up).toBeChecked();
    expect(up).toHaveAccessibleDescription(
      `They go under “${guide}” and keep their order.`,
    );
    await expect(axe(dialog)).resolves.toHaveNoViolations();
    await user.click(confirm);
    await waitFor(() => {
      expect(pageTitles().slice(3, 7)).toStrictEqual([
        "Part-month charges",
        "When to give a credit note",
        "Who can approve a refund",
        "Receipts that do not arrive",
      ]);
    });
  });

  it("archives the pages below too when asked, counting every level", async () => {
    const { user } = await openPages();

    await showChildPages(user, guide);

    const { dialog, confirm } = await ask(user, "Part-month charges");

    await within(dialog).findByText(
      "It has 3 pages below it. What should happen to them?",
    );
    expect(
      within(dialog).getByRole("radio", { name: "Move them up a level" }),
    ).toHaveAccessibleDescription(
      `Its child page goes under “${guide}”, with the pages below it.`,
    );
    await user.click(
      within(dialog).getByRole("radio", { name: "Archive them too" }),
    );
    await user.click(confirm);

    const others = await screen.findByRole("list", { name: "Other documents" });

    expect(within(others).getAllByRole("link")).toHaveLength(4);
    expect(others).toHaveTextContent("The same words in Portuguese");
  });

  it("says where the child pages of a page at the top go, and those below them", async () => {
    const { user } = await openPages();
    const { dialog } = await ask(user, guide);

    expect(
      within(dialog).getByRole("radio", { name: "Move them up a level" }),
    ).toHaveAccessibleDescription(
      "Its 3 child pages go to the top level, with the pages below them.",
    );
  });

  it("speaks of one page when there is one", async () => {
    const { user } = await openPages();

    await showChildPages(
      user,
      guide,
      "Part-month charges",
      "How the sum is worked out",
    );

    const { dialog } = await ask(
      user,
      "What the invoice says when a customer changes plan twice in the same month",
    );

    await expect(
      within(dialog).findByText(
        "It has 1 page below it. What should happen to it?",
      ),
    ).resolves.toBeVisible();
    expect(
      within(dialog).getByRole("radio", { name: "Move it up a level" }),
    ).toHaveAccessibleDescription("It goes under “How the sum is worked out”.");
  });

  it("shows the choice when someone added a child page meanwhile, and archives nothing", async () => {
    const { user } = await openPages();
    const { dialog, confirm } = await ask(user, brief);

    projectDocuments.push(
      ...supportPages.slice(0, 1).map((page) => ({
        ...page,
        id: webId("document", 199),
        title: "Late fees",
        parentId: webDocumentIds.brief,
      })),
    );
    await user.click(confirm);
    await expect(within(dialog).findByRole("alert")).resolves.toHaveTextContent(
      "Someone added a page below it, so nothing was archived. Choose what should happen to it.",
    );
    await expect(
      within(dialog).findByRole("radio", { name: "Move it up a level" }),
    ).resolves.toBeChecked();
    await user.click(confirm);
    await waitFor(() => {
      expect(pageTitles()).toStrictEqual(["Late fees", billing, guide]);
    });
  });

  it("stays open with the API's reason when it is refused", async () => {
    const { user } = await openPages();
    const { dialog, confirm } = await ask(user, brief);

    failNext({ status: 403, path: "/api/v1/documents/", method: "POST" });
    await user.click(confirm);
    await expect(within(dialog).findByRole("alert")).resolves.toHaveTextContent(
      "You do not have permission to do that.",
    );
    expect(confirm).toBeEnabled();
  });

  it("gives the focus back to the page when it is cancelled", async () => {
    const { user } = await openPages();
    const { dialog } = await ask(user, brief);

    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: `Actions for ${brief}` }),
      ).toHaveFocus();
    });
  });
});
