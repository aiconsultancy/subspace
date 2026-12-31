import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { afterEach, describe, expect, it, vi } from "vitest";

import { editIssue, fetchIssue } from "@/integrations/issues/api.ts";
import { issueKeys } from "@/integrations/issues/keys.ts";
import { holdEdits, loseAnswer } from "@/test/issues.ts";
import { failNext } from "@/mocks/state.ts";
import { renderApp } from "@/test/render.tsx";

async function properties(key = "PLAT-31") {
  const user = userEvent.setup();
  const rendered = await renderApp(`/issues/${key}`);

  await screen.findByText(
    "Stream issue changes to the web app over server-sent events",
  );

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
      within(panel).queryByRole("button", { name: "Save priority" }),
    ).toBeNull();
    expect(
      within(panel).getByRole("button", { name: "Edit state" }),
    ).toBeDisabled();

    await user.selectOptions(select, "Low");

    await waitFor(() => {
      expect(
        within(panel).getByRole("button", { name: "Edit priority" }),
      ).toHaveFocus();
    });
    expect(panel).toHaveTextContent("Low");
  });

  it("clears just the owner and keeps the assignee", async () => {
    const { user, panel, services } = await properties();
    const before = await fetchIssue(services.api, "PLAT-31");
    const { writes, release } = holdEdits();
    release();
    await user.click(within(panel).getByRole("button", { name: "Edit owner" }));
    await user.selectOptions(
      within(panel).getByRole("combobox", { name: "Owner" }),
      "No owner",
    );
    await within(panel).findByRole("button", { name: "Edit owner" });
    expect(writes).toStrictEqual([{ version: before.version, ownerId: null }]);
    expect(panel).toHaveTextContent("No owner");
    await expect(fetchIssue(services.api, "PLAT-31")).resolves.toMatchObject({
      owner: null,
      assignee: before.assignee,
    });
  });

  it("coalesces rapid choices, even a return to the original priority", async () => {
    const { user, panel } = await properties();
    const { writes, release } = holdEdits();
    await user.click(
      within(panel).getByRole("button", { name: "Edit priority" }),
    );
    const select = within(panel).getByRole("combobox", { name: "Priority" });
    await user.selectOptions(select, "Low");
    await user.selectOptions(select, "High");
    await user.selectOptions(select, "Urgent");
    expect(select).toHaveDisplayValue("Urgent");
    expect(writes).toStrictEqual([{ version: 1, priority: 4 }]);
    release();
    await within(panel).findByRole("button", { name: "Edit priority" });
    expect(writes).toStrictEqual([
      { version: 1, priority: 4 },
      { version: 2, priority: 1 },
    ]);
    expect(panel).toHaveTextContent("Urgent");
  });

  it("keeps labels open and saves the latest set in order", async () => {
    const { user, panel, services } = await properties();
    const { writes, release } = holdEdits();
    await user.click(
      within(panel).getByRole("button", { name: "Edit labels" }),
    );
    const api = await within(panel).findByRole("checkbox", { name: "api" });
    const bug = await within(panel).findByRole("checkbox", { name: "bug" });
    await user.click(api);
    await user.click(bug);
    await user.keyboard("{Escape}");
    expect(bug).toBeChecked();
    release();
    await waitFor(() => {
      expect(
        within(panel).getByRole("button", { name: "Close labels" }),
      ).toBeEnabled();
    });
    expect(writes).toMatchObject([{ version: 1 }, { version: 2 }]);
    const updated = await fetchIssue(services.api, "PLAT-31");
    expect(updated.labels.map((label) => label.name).toSorted()).toStrictEqual([
      "bug",
      "security",
      "web",
    ]);
    expect(bug).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(
      within(panel).getByRole("button", { name: "Edit labels" }),
    ).toHaveFocus();
  });

  it("keeps the most recent choice on failure until an explicit retry", async () => {
    const { user, panel } = await properties();
    const { writes, release } = holdEdits();
    failNext({ status: 503, path: "/issues/PLAT-31", method: "PATCH" });
    await user.click(
      within(panel).getByRole("button", { name: "Edit priority" }),
    );
    const select = within(panel).getByRole("combobox", { name: "Priority" });
    await user.selectOptions(select, "Low");
    await user.selectOptions(select, "High");
    release();
    await within(panel).findByRole("alert");
    expect(select).toHaveDisplayValue("High");
    await user.selectOptions(select, "Medium");
    expect(writes).toHaveLength(1);
    await user.keyboard("{Enter}");
    await within(panel).findByRole("button", { name: "Edit priority" });
    expect(writes).toStrictEqual([
      { version: 1, priority: 4 },
      { version: 1, priority: 3 },
    ]);
  });

  it("drops queued changes if the issue becomes read only during a save", async () => {
    const { user, panel, services } = await properties();
    const issue = await fetchIssue(services.api, "PLAT-31");
    const { writes, release } = holdEdits();
    await user.click(
      within(panel).getByRole("button", { name: "Edit priority" }),
    );
    const select = within(panel).getByRole("combobox", { name: "Priority" });
    await user.selectOptions(select, "Low");
    await user.selectOptions(select, "High");
    services.queryClient.setQueryData(issueKeys.detail("PLAT-31"), {
      ...issue,
      archivedAt: "2026-12-06T00:00:00Z",
      version: 3,
    });
    await within(panel).findByText(/can no longer be changed/u);
    release();
    await waitFor(() => {
      expect(services.queryClient.isMutating()).toBe(0);
    });
    expect(writes).toHaveLength(1);
    expect(
      within(panel).queryByRole("button", { name: "Edit priority" }),
    ).toBeNull();
  });

  it("does not publish an old response or its queue after an access reset", async () => {
    const { user, panel, services } = await properties();
    const { writes, release } = holdEdits();
    await user.click(
      within(panel).getByRole("button", { name: "Edit priority" }),
    );
    const select = within(panel).getByRole("combobox", { name: "Priority" });
    await user.selectOptions(select, "Low");
    await user.selectOptions(select, "High");
    services.accessResets.run();
    await within(panel).findByRole("button", { name: "Edit priority" });
    release();
    await waitFor(() => {
      expect(services.queryClient.isMutating()).toBe(0);
    });
    expect(writes).toHaveLength(1);
    expect(panel).toHaveTextContent("Urgent");
  });

  it("keeps focus while Clear replaces a draft with a single write", async () => {
    const { user, panel } = await properties();
    const { writes, release } = holdEdits();
    await user.click(
      within(panel).getByRole("button", { name: "Edit due date" }),
    );
    const date = within(panel).getByLabelText("Due date");
    fireEvent.change(date, { target: { value: "2026-11-12" } });
    await user.click(
      within(panel).getByRole("button", { name: "Clear due date" }),
    );
    expect(date).toHaveFocus();
    expect(date).toHaveAttribute("readonly");
    release();

    const pencil = await within(panel).findByRole("button", {
      name: "Edit due date",
    });

    expect(pencil).toHaveFocus();
    expect(writes).toStrictEqual([{ version: 1, dueDate: null }]);
  });

  it("keeps intermediate dates without key events and ignores Enter during composition", async () => {
    const { user, panel } = await properties();
    const { writes, release } = holdEdits();
    await user.click(
      within(panel).getByRole("button", { name: "Edit due date" }),
    );
    const date = within(panel).getByLabelText("Due date");
    fireEvent.input(date, { target: { value: "0002-01-03" } });
    fireEvent.keyDown(date, { key: "Enter", isComposing: true });
    fireEvent.input(date, { target: { value: "2027-01-03" } });
    expect(date).toHaveValue("2027-01-03");
    expect(writes).toHaveLength(0);
    release();
    await user.tab();
    await within(panel).findByRole("button", { name: "Edit due date" });
    expect(writes).toStrictEqual([{ version: 1, dueDate: "2027-01-03" }]);
  });

  it("discards a picked date without saving it on blur", async () => {
    const { user, panel } = await properties();
    const { writes, release } = holdEdits();
    release();
    await user.click(
      within(panel).getByRole("button", { name: "Edit due date" }),
    );
    fireEvent.change(within(panel).getByLabelText("Due date"), {
      target: { value: "2027-01-03" },
    });
    await user.click(
      within(panel).getByRole("button", { name: "Discard due date change" }),
    );
    await within(panel).findByRole("button", { name: "Edit due date" });
    expect(panel).toHaveTextContent("12 Dec 2026");
    expect(writes).toHaveLength(0);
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
    fireEvent.keyDown(date, { key: "1" });
    fireEvent.change(date, { target: { value: "2026-11-12" } });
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
    await screen.findByText(
      "Answer version conflicts with the current version",
    );

    const panel = screen.getByRole("complementary", { name: "Properties" });
    const { writes, release } = holdEdits("PLAT-9");

    await user.click(within(panel).getByRole("button", { name: "Edit type" }));
    await user.selectOptions(
      within(panel).getByRole("combobox", { name: "Type" }),
      "Tracker",
    );
    expect(panel).toHaveTextContent("Saving removes the estimate.");
    expect(writes).toHaveLength(0);
    release();
    await user.click(within(panel).getByRole("button", { name: "Save type" }));

    await waitFor(() => {
      expect(
        within(panel).queryByRole("combobox", { name: "Type" }),
      ).toBeNull();
    });
    expect(within(panel).getByText("Tracker")).toBeVisible();
    expect(writes).toStrictEqual([
      { version: 1, type: "tracker", estimate: null, parentId: null },
    ]);
  });

  it("keeps the draft on top of their change after a conflict", async () => {
    const { user, panel, services } = await properties();

    await user.click(
      within(panel).getByRole("button", { name: "Edit priority" }),
    );

    const select = within(panel).getByRole("combobox", { name: "Priority" });

    // Someone else renames the issue meanwhile.
    const current = await fetchIssue(services.api, "PLAT-31");

    await editIssue(services.api, "PLAT-31", {
      version: current.version,
      title: "Stream issue changes over SSE",
    });
    await user.selectOptions(select, "Low");

    await expect(within(panel).findByRole("alert")).resolves.toHaveTextContent(
      "Someone else changed this issue. Check their changes before saving again.",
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

  it("closes after one save whose answer was lost", async () => {
    const { user, panel } = await properties();
    const writes = loseAnswer("patch", "PLAT-31", 2);

    await user.click(
      within(panel).getByRole("button", { name: "Edit priority" }),
    );
    await user.selectOptions(
      within(panel).getByRole("combobox", { name: "Priority" }),
      "Low",
    );
    await within(panel).findByRole("button", { name: "Edit priority" });
    await waitFor(() => {
      expect(panel).toHaveTextContent("Low");
    });
    expect(writes).toHaveLength(1);
  });

  it("asks before it saves a later choice over an edit it has not seen", async () => {
    const { user, panel, services } = await properties();

    const { promise: hold, resolve: release } = Promise.withResolvers<void>();

    const writes = loseAnswer("patch", "PLAT-31", 2, {
      hold,
      renamedTo: "Stream issue changes over SSE",
    });

    await user.click(
      within(panel).getByRole("button", { name: "Edit priority" }),
    );
    const select = within(panel).getByRole("combobox", { name: "Priority" });
    await user.selectOptions(select, "Low");
    await user.selectOptions(select, "Urgent");
    release();

    await expect(within(panel).findByRole("alert")).resolves.toHaveTextContent(
      "PLAT-31 was saved, but it could not be read back.",
    );
    const save = within(panel).getByRole("button", { name: "Save priority" });
    await waitFor(() => {
      expect(save).toBeEnabled();
    });
    expect(select).toHaveDisplayValue("Urgent");
    expect(writes).toStrictEqual([{ version: 1, priority: 4 }]);

    await user.click(save);
    await within(panel).findByRole("button", { name: "Edit priority" });
    await expect(fetchIssue(services.api, "PLAT-31")).resolves.toMatchObject({
      title: "Stream issue changes over SSE",
      priority: 1,
      version: 4,
    });
  });

  it("shows the API's field messages on a 422", async () => {
    const { user, panel } = await properties();

    await user.click(
      within(panel).getByRole("button", { name: "Edit priority" }),
    );
    failNext({ status: 422, path: "/issues/PLAT-31", method: "PATCH" });
    await user.selectOptions(
      within(panel).getByRole("combobox", { name: "Priority" }),
      "High",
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
    failNext({ status: 403, path: "/issues/PLAT-31", method: "PATCH" });
    await user.selectOptions(
      within(panel).getByRole("combobox", { name: "Priority" }),
      "High",
    );

    await expect(within(panel).findByRole("alert")).resolves.toHaveTextContent(
      "You do not have permission to do that.",
    );
  });

  it("asks before leaving with a changed draft", async () => {
    const { user, panel, router } = await properties();
    failNext({ status: 503, path: "/issues/PLAT-31", method: "PATCH" });

    await user.click(
      within(panel).getByRole("button", { name: "Edit priority" }),
    );
    await user.selectOptions(
      within(panel).getByRole("combobox", { name: "Priority" }),
      "Low",
    );
    await within(panel).findByRole("alert");
    await user.click(screen.getByRole("link", { name: "My issues" }));

    const ask = await screen.findByRole("alertdialog", {
      name: "Leave this page?",
    });

    await user.click(within(ask).getByRole("button", { name: "Keep editing" }));

    expect(router.state.location.pathname).toBe("/issues/PLAT-31");
    await waitFor(() => {
      expect(screen.getByRole("link", { name: "My issues" })).toHaveFocus();
    });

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
