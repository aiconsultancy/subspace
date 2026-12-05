import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { afterEach, describe, expect, it, vi } from "vitest";

import { editIssue, fetchIssue } from "@/integrations/issues/api.ts";
import { failNext } from "@/mocks/state.ts";
import { loaded } from "@/test/issues.ts";
import { renderApp } from "@/test/render.tsx";

async function properties(key = "PLAT-31") {
  const user = userEvent.setup();
  const rendered = await renderApp(`/issues/${key}`);

  await loaded("Stream issue changes to the web app over server-sent events");

  const panel = screen.getByRole("complementary", { name: "Properties" });

  return { user, panel, ...rendered };
}

describe("the Properties panel", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("edits one property in place and saves it", async () => {
    const { user, panel } = await properties();

    await user.click(
      within(panel).getByRole("button", { name: "Edit priority" }),
    );

    const select = within(panel).getByRole("combobox", { name: "Priority" });

    expect(select).toHaveFocus();
    expect(
      within(panel).getByRole("button", { name: "Save priority" }),
    ).toBeDisabled();
    expect(
      within(panel).getByRole("button", { name: "Edit state" }),
    ).toBeDisabled();

    await user.selectOptions(select, "Low");
    await user.click(
      within(panel).getByRole("button", { name: "Save priority" }),
    );

    await waitFor(() => {
      expect(
        within(panel).getByRole("button", { name: "Edit priority" }),
      ).toHaveFocus();
    });
    expect(panel).toHaveTextContent("Low");
  });

  it("passes an accessibility check while editing", async () => {
    const { user, panel } = await properties();

    await user.click(
      within(panel).getByRole("button", { name: "Edit labels" }),
    );
    await within(panel).findByRole("checkbox", { name: /api/u });

    await expect(axe(panel)).resolves.toHaveNoViolations();
  });

  it("discards with Escape and starts with F2", async () => {
    const { user, panel } = await properties();
    const pencil = within(panel).getByRole("button", { name: "Edit due date" });

    pencil.focus();
    await user.keyboard("{F2}");

    const date = within(panel).getByLabelText("Due date");

    expect(date).toHaveFocus();
    await user.click(
      within(panel).getByRole("button", { name: "Clear due date" }),
    );
    await user.keyboard("{Escape}");

    expect(
      within(panel).getByRole("button", { name: "Edit due date" }),
    ).toHaveFocus();
    expect(panel).toHaveTextContent("12 Dec 2026");
  });

  it("explains a type change that leaves the tracker", async () => {
    const { user, panel } = await properties();

    await user.click(within(panel).getByRole("button", { name: "Edit type" }));
    await user.selectOptions(
      within(panel).getByRole("combobox", { name: "Type" }),
      "Tracker",
    );

    expect(
      within(panel).getByText(
        "A tracker can't be a sub-issue, so saving takes it out of PLAT-1.",
      ),
    ).toBeInTheDocument();
  });

  it("makes an estimated issue a tracker, dropping its estimate", async () => {
    const user = userEvent.setup();

    await renderApp("/issues/PLAT-9");
    await loaded("Answer version conflicts with the current version");

    const panel = screen.getByRole("complementary", { name: "Properties" });

    await user.click(within(panel).getByRole("button", { name: "Edit type" }));
    await user.selectOptions(
      within(panel).getByRole("combobox", { name: "Type" }),
      "Tracker",
    );
    await user.click(within(panel).getByRole("button", { name: "Save type" }));

    await waitFor(() => {
      expect(
        within(panel).queryByRole("combobox", { name: "Type" }),
      ).toBeNull();
    });
    expect(within(panel).getByText("Tracker")).toBeVisible();
    expect(within(panel).queryByRole("alert")).toBeNull();
  });

  it("keeps the draft on top of their change after a conflict", async () => {
    const { user, panel, services } = await properties();

    await user.click(
      within(panel).getByRole("button", { name: "Edit priority" }),
    );

    const select = within(panel).getByRole("combobox", { name: "Priority" });

    await user.selectOptions(select, "Low");

    // Someone else renames the issue meanwhile.
    const current = await fetchIssue(services.api, "PLAT-31");

    await editIssue(services.api, "PLAT-31", {
      version: current.version,
      title: "Stream issue changes over SSE",
    });
    await user.keyboard("{Enter}");

    await expect(within(panel).findByRole("alert")).resolves.toHaveTextContent(
      "Someone else changed this issue. Your change is kept on their version; save it again.",
    );
    expect(select).toHaveAttribute("aria-invalid", "true");
    expect(select).toHaveDisplayValue("Low");

    await waitFor(() => {
      expect(
        within(panel).getByRole("button", { name: "Save priority" }),
      ).toBeEnabled();
    });
    await user.click(
      within(panel).getByRole("button", { name: "Save priority" }),
    );

    await waitFor(() => {
      expect(
        within(panel).getByRole("button", { name: "Edit priority" }),
      ).toHaveFocus();
    });
    await expect(fetchIssue(services.api, "PLAT-31")).resolves.toMatchObject({
      title: "Stream issue changes over SSE",
      priority: 4,
    });
  });

  it("shows the API's field messages on a 422", async () => {
    const { user, panel } = await properties();

    await user.click(
      within(panel).getByRole("button", { name: "Edit priority" }),
    );
    await user.selectOptions(
      within(panel).getByRole("combobox", { name: "Priority" }),
      "High",
    );
    failNext({ status: 422, path: "/issues/PLAT-31", method: "PATCH" });
    await user.click(
      within(panel).getByRole("button", { name: "Save priority" }),
    );

    await expect(within(panel).findByRole("alert")).resolves.toHaveTextContent(
      "Enter a title.",
    );
  });

  it("says when permission is refused", async () => {
    const { user, panel } = await properties();

    await user.click(
      within(panel).getByRole("button", { name: "Edit priority" }),
    );
    await user.selectOptions(
      within(panel).getByRole("combobox", { name: "Priority" }),
      "High",
    );
    failNext({ status: 403, path: "/issues/PLAT-31", method: "PATCH" });
    await user.click(
      within(panel).getByRole("button", { name: "Save priority" }),
    );

    await expect(within(panel).findByRole("alert")).resolves.toHaveTextContent(
      "You do not have permission to do that.",
    );
  });

  it("asks before leaving with a changed draft", async () => {
    const { user, panel, router } = await properties();

    await user.click(
      within(panel).getByRole("button", { name: "Edit priority" }),
    );
    await user.selectOptions(
      within(panel).getByRole("combobox", { name: "Priority" }),
      "Low",
    );
    await user.click(screen.getByRole("link", { name: "My issues" }));

    const ask = await screen.findByRole("alertdialog", {
      name: "Leave this page?",
    });

    await user.click(within(ask).getByRole("button", { name: "Keep editing" }));

    expect(router.state.location.pathname).toBe("/issues/PLAT-31");

    await user.click(screen.getByRole("link", { name: "My issues" }));
    await user.click(
      within(
        await screen.findByRole("alertdialog", { name: "Leave this page?" }),
      ).getByRole("button", { name: "Discard" }),
    );

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/issues/mine");
    });
  });
});
