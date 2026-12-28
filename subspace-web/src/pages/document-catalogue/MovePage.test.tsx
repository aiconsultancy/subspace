import { screen, waitFor, within } from "@testing-library/react";
import { axe } from "jest-axe";
import { http } from "msw";
import { describe, expect, it } from "vitest";

import { webDocumentIds } from "@/mocks/fixtures/web/ids.ts";
import { replace } from "@/mocks/handlers/documents-store.ts";
import { holdNextRequest } from "@/test/hold-request.ts";
import { server } from "@/test/msw-server.ts";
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

async function openDrawer(user: UserEvent, title: string) {
  await pick(user, title, "Move under…");

  const dialog = await screen.findByRole("dialog", { name: `Move “${title}”` });

  return {
    dialog,
    place: await within(dialog).findByLabelText("Put it under"),
    move: within(dialog).getByRole("button", { name: "Move page" }),
  };
}

/** Someone else saves the page just before the next move of it arrives. */
function saveElsewhere(id: string) {
  server.use(
    http.put(
      `*/api/v1/documents/${id}/parent`,
      () => {
        replace(id, {});
      },
      { once: true },
    ),
  );
}

describe("moving a page under another", () => {
  it("lists every place in tree order, and moves the page with those below it", async () => {
    const { user } = await openPages();

    await showChildPages(user, guide);

    const { dialog, place, move } = await openDrawer(
      user,
      "Refunds and credit notes",
    );

    expect(
      within(place)
        .getAllByRole("option")
        .map((option) => option.textContent.trim())
        .slice(0, 6),
    ).toStrictEqual([
      "Choose a page",
      "No page, the top level",
      brief,
      billing,
      guide,
      "Part-month charges",
    ]);
    expect(place).toHaveAccessibleDescription(
      "The 2 pages below it move with it.",
    );
    expect(move).toBeDisabled();
    await expect(axe(dialog)).resolves.toHaveNoViolations();
    await user.selectOptions(place, billing);
    await user.click(move);
    await waitFor(() => {
      expect(pageTitles()).toStrictEqual([
        brief,
        billing,
        "Refunds and credit notes",
        guide,
        "Part-month charges",
        "Receipts that do not arrive",
      ]);
    });
  });

  it("says that it moved, and gives the focus back to the page", async () => {
    const { user } = await openPages();

    await showChildPages(user, guide);

    const { place, move } = await openDrawer(user, brief);

    await user.selectOptions(place, guide);
    await user.click(move);
    await expect(
      screen.findByText(`“${brief}” moved under “${guide}”.`),
    ).resolves.toBeInTheDocument();
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: `Actions for ${brief}` }),
      ).toHaveFocus();
    });
  });

  it("shows it at its place in a branch that was closed", async () => {
    const { user } = await openPages();
    const { place, move } = await openDrawer(user, brief);

    await user.selectOptions(
      place,
      within(place).getByRole("option", {
        name: (name) => name.trim() === "Refunds and credit notes",
      }),
    );
    await user.click(move);
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: `Actions for ${brief}` }),
      ).toHaveFocus();
    });
    expect(pageTitles()).toContain("Refunds and credit notes");
  });

  it("takes a page back to the top level, at the end", async () => {
    const { user } = await openPages();

    await showChildPages(user, guide);

    const { place, move } = await openDrawer(user, "Part-month charges");

    await user.selectOptions(place, "No page, the top level");
    await user.click(move);
    await waitFor(() => {
      expect(pageTitles().at(-1)).toBe("Part-month charges");
    });
  });

  it("says why a place does not fit before the person presses Move", async () => {
    const { user } = await openPages();

    await showChildPages(user, guide);

    const { place, move } = await openDrawer(user, "Part-month charges");

    const reasons = [
      ["Part-month charges", "“Part-month charges” can’t go under itself."],
      [
        "How the sum is worked out",
        "“How the sum is worked out” is below “Part-month charges”. Choose a page outside it.",
      ],
      [
        "Refunds and credit notes",
        "That would put “The same words in Portuguese” six levels down. Five is the most.",
      ],
    ] as const;

    for (const [title, reason] of reasons) {
      const option = within(place).getByRole("option", {
        name: (name) => name.trim() === title,
      });

      // One choice at a time, as a person makes them.
      // oxlint-disable-next-line eslint/no-await-in-loop
      await user.selectOptions(place, option);
      expect(place).toHaveAccessibleDescription(
        `${reason} The 3 pages below it move with it.`,
      );
      expect(move).toBeDisabled();
    }
  });

  it("does not move a page that changed meanwhile, says so and moves it when asked again", async () => {
    const { user } = await openPages();
    const { dialog, place, move } = await openDrawer(user, brief);

    await user.selectOptions(place, billing);
    saveElsewhere(webDocumentIds.brief);
    await user.click(move);
    await expect(
      within(dialog).findByText(
        `“${brief}” changed before your move, so it was not moved. Check it, then move it again.`,
      ),
    ).resolves.toBeVisible();
    // Another try has to send the version that the page has now.
    await waitFor(() => {
      expect(move).toBeEnabled();
    });
    await user.click(move);
    await expect(
      screen.findByText(`“${brief}” moved under “${billing}”.`),
    ).resolves.toBeInTheDocument();
  });
});

describe("another place chosen after a conflict", () => {
  it("waits until the page has been read again", async () => {
    const { user } = await openPages();
    const { dialog, place, move } = await openDrawer(user, brief);

    await user.selectOptions(place, billing);
    saveElsewhere(webDocumentIds.brief);

    const tree = holdNextRequest("*/api/v1/documents", "get");

    await user.click(move);
    await within(dialog).findByText(/changed before your move/u);
    await user.selectOptions(place, guide);
    expect(move).toBeDisabled();
    tree.release();
    await waitFor(() => {
      expect(move).toBeEnabled();
    });
    await user.click(move);
    await expect(
      screen.findByText(`“${brief}” moved under “${guide}”.`),
    ).resolves.toBeInTheDocument();
  });
});

describe("moving a page up or down", () => {
  it("swaps it with the page beside it, says so and keeps the focus", async () => {
    const { user } = await openPages();

    await pick(user, guide, "Move up");
    await waitFor(() => {
      expect(pageTitles()).toStrictEqual([brief, guide, billing]);
    });
    expect(screen.getByText(`“${guide}” moved up.`)).toBeInTheDocument();
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: `Actions for ${guide}` }),
      ).toHaveFocus();
    });
    await pick(user, brief, "Move down");
    await waitFor(() => {
      expect(pageTitles()).toStrictEqual([guide, brief, billing]);
    });
  });

  it("goes past the page beside it on screen, whatever is archived between them", async () => {
    replace(webDocumentIds.billing, { archivedAt: "2026-12-01T09:00:00Z" });

    const { user } = await openPages();

    await pick(user, guide, "Move up");
    await waitFor(() => {
      expect(pageTitles()).toStrictEqual([guide, brief]);
    });
  });

  it("orders child pages among themselves", async () => {
    const { user } = await openPages();

    await showChildPages(user, guide);
    await pick(user, "Receipts that do not arrive", "Move up");
    await waitFor(() => {
      expect(pageTitles().slice(3)).toStrictEqual([
        "Part-month charges",
        "Receipts that do not arrive",
        "Refunds and credit notes",
      ]);
    });
  });

  it("changes nothing after a conflict, and says what happened", async () => {
    const { user, services } = await openPages();

    saveElsewhere(webDocumentIds.supportGuide);
    await pick(user, guide, "Move up");
    await expect(screen.findByRole("alert")).resolves.toHaveTextContent(
      `“${guide}” changed before your move, so it was not moved. Check it, then move it again.`,
    );
    expect(pageTitles()).toStrictEqual([brief, billing, guide]);
    // Once the tree has been read again, the next try sends the new version.
    await waitFor(() => {
      expect(services.queryClient.isFetching()).toBe(0);
    });
    await pick(user, guide, "Move up");
    await waitFor(() => {
      expect(pageTitles()).toStrictEqual([brief, guide, billing]);
    });
  });
});
