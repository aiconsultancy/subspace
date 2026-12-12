import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { loaded } from "@/test/issues.ts";
import { renderApp } from "@/test/render.tsx";

const rootText = /Should the stream share/u;
const replyText = /Scope the token to/u;

async function archiveFirstThread() {
  const user = userEvent.setup();
  await renderApp("/issues/PLAT-31", { persona: "admin" });
  await loaded("Comments");

  const panel = within(screen.getByRole("region", { name: "Activity" }));
  const disclosure = panel.getByRole("button", { name: "Archived threads" });
  const root = panel.getByText(rootText).closest("li");

  if (!root) throw new Error("Missing comment thread");
  await user.click(
    within(root).getByRole("button", { name: "Archive thread" }),
  );

  await waitFor(() => {
    expect(panel.queryByText(rootText)).not.toBeInTheDocument();
    expect(panel.queryByText(replyText)).not.toBeInTheDocument();
    expect(disclosure).toHaveFocus();
  });

  await user.click(disclosure);

  return {
    user,
    panel,
    disclosure,
    history: panel.getByRole("region", { name: "Archived threads" }),
  };
}

describe("archived threads", () => {
  it("reads archived replies on demand and keeps the history read-only", async () => {
    const { user, history } = await archiveFirstThread();
    const archive = within(history);

    await expect(archive.findByText(rootText)).resolves.toBeVisible();
    expect(archive.queryByText(replyText)).not.toBeInTheDocument();
    await user.click(archive.getByRole("button", { name: "Show replies (1)" }));
    await expect(archive.findByText(replyText)).resolves.toBeVisible();
    expect(
      archive.queryByRole("button", { name: "Edit" }),
    ).not.toBeInTheDocument();
    await expect(axe(history)).resolves.toHaveNoViolations();
  });

  it("restores the original discussion and leaves the other thread visible", async () => {
    const { user, panel, disclosure, history } = await archiveFirstThread();
    const archive = within(history);

    await user.click(
      await archive.findByRole("button", { name: "Restore thread" }),
    );
    await expect(
      archive.findByText("No archived threads."),
    ).resolves.toBeVisible();
    expect(panel.getByText(rootText)).toBeVisible();
    expect(panel.getByText(replyText)).toBeVisible();
    expect(panel.getByText(/Proxies buffer responses/u)).toBeVisible();
    expect(disclosure).toHaveFocus();
  });
});
