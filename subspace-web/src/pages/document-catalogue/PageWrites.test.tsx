import { screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { failNext } from "@/mocks/state.ts";
import { holdNextRequest } from "@/test/hold-request.ts";
import { goOffline } from "@/test/offline.ts";
import { openPages, pick } from "@/test/page-tree.ts";

import type { UserEvent } from "@testing-library/user-event";

const brief = "Customer portal brief";
const billing = "How billing fits together";

/** Opens the question whether to archive the page. */
async function askArchive(user: UserEvent) {
  await pick(user, brief, "Archive…");

  const dialog = await screen.findByRole("alertdialog");

  return {
    dialog,
    confirm: within(dialog).getByRole("button", { name: "Archive page" }),
  };
}

/** Opens the drawer that moves the page, with its new place chosen. */
async function chooseMove(user: UserEvent) {
  await pick(user, brief, "Move under…");

  const dialog = await screen.findByRole("dialog");
  const place = await within(dialog).findByLabelText("Put it under");

  await user.selectOptions(place, billing);

  return {
    dialog,
    place,
    confirm: within(dialog).getByRole("button", { name: "Move page" }),
  };
}

describe("a change to the page tree that is on its way", () => {
  it("keeps the move drawer open and as it is until the API has answered", async () => {
    const { user } = await openPages();
    const { dialog, place, confirm } = await chooseMove(user);
    const held = holdNextRequest("*/api/v1/documents/:reference/parent", "put");

    await user.click(confirm);
    await within(dialog).findByRole("button", { name: "Moving…" });
    expect(place).toBeDisabled();
    await user.keyboard("{Escape}");
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(dialog).toBeInTheDocument();
    held.release();
    await expect(
      screen.findByText(`“${brief}” moved under “${billing}”.`),
    ).resolves.toBeInTheDocument();
    expect(dialog).not.toBeInTheDocument();
  });

  it("keeps the archive question open, which then shows a refusal", async () => {
    const { user } = await openPages();
    const { dialog, confirm } = await askArchive(user);

    failNext({ status: 403, path: "/api/v1/documents/", method: "POST" });

    const held = holdNextRequest("*/api/v1/documents/:reference/archive");

    await user.click(confirm);
    await user.click(
      await within(dialog).findByRole("button", { name: "Close" }),
    );
    await user.keyboard("{Escape}");
    expect(dialog).toBeInTheDocument();
    held.release();
    await expect(within(dialog).findByRole("alert")).resolves.toHaveTextContent(
      "You do not have permission to do that.",
    );
  });
});

describe("a change to the page tree without a network", () => {
  it.each([
    ["move", chooseMove],
    ["archiving", askArchive],
  ])("fails the %s at once, and lets the person close it", async (_, open) => {
    const { user } = await openPages();
    const { dialog, confirm } = await open(user);

    goOffline();
    await user.click(confirm);
    await expect(
      within(dialog).findByText(/Check your connection/u),
    ).resolves.toBeVisible();
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(dialog).not.toBeInTheDocument();
  });
});
