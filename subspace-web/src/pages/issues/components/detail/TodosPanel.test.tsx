import { fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { http } from "msw";
import { describe, expect, it } from "vitest";

import { issueKeys } from "@/integrations/issues/keys.ts";
import { call } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

import type { IssueDetail } from "@/integrations/issues/types.ts";

const issuePath = "/issues/PLAT-31";
const todoPath = `${issuePath}/todos/00000000-0000-4000-8000-000000000902`;
const original = "Send a keepalive every 15 seconds";

async function openEditor(path = issuePath) {
  const user = userEvent.setup();
  const { container, services } = await renderApp(path);
  const trigger = await screen.findByRole("button", { name: "Edit to-do 2" });

  await user.click(trigger);

  const field = screen.getByRole("textbox", { name: "To-do text" });

  expect(field).toHaveFocus();
  expect(field).toHaveValue(original);

  return { user, container, services, trigger, field };
}

describe("inline checklist editing", () => {
  it("explains entries above the limit or with an internal line break", async () => {
    const { field } = await openEditor();
    const text = "a".repeat(2000);
    const save = screen.getByRole("button", { name: "Save" });

    fireEvent.change(field, { target: { value: `${text}a` } });

    expect(save).toBeDisabled();
    expect(field).toHaveAccessibleDescription("Use 2,000 characters or fewer.");

    fireEvent.change(field, { target: { value: "First line\nSecond line" } });

    expect(save).toBeDisabled();
    expect(field).toHaveAccessibleDescription(
      "Put the to-do text on a single line.",
    );
  });

  it("saves a 2,000-character line and returns keyboard focus to the item", async () => {
    const { user, container, trigger, field } = await openEditor();
    const text = "a".repeat(2000);

    fireEvent.change(field, { target: { value: text } });
    await expect(axe(container)).resolves.toHaveNoViolations();
    await user.keyboard("{Enter}");

    const item = await screen.findByRole("checkbox", { name: text });

    expect(item).not.toBeChecked();
    expect(trigger).toHaveFocus();
  });

  it("keeps a stale draft and reapplies it to the latest version only on request", async () => {
    const { body } = await call<IssueDetail>(issuePath);
    const { user, field } = await openEditor(`/issues/${body.id}`);
    const draft = "Test the keepalive timing after a reconnect.";
    const latest = "Send a keepalive every 20 seconds.";

    fireEvent.change(field, { target: { value: draft } });

    const remote = await call(todoPath, {
      method: "PATCH",
      token: "mock-contributor",
      body: { text: latest, done: true, version: 1 },
    });

    expect(remote.status).toBe(200);

    const latestResponse = Promise.withResolvers<void>();

    server.use(
      http.get(`*/api/v1/issues/${body.id.toUpperCase()}`, async () => {
        await latestResponse.promise;
      }),
    );

    try {
      await user.click(screen.getByRole("button", { name: "Save" }));
      await screen.findByRole("button", { name: "Refresh to-do" });
    } finally {
      latestResponse.resolve();
    }

    const apply = await screen.findByRole("button", { name: "Apply draft" });

    const editor = within(screen.getByRole("form", { name: "Edit to-do" }));

    expect(editor.getByRole("status")).toHaveTextContent(
      `Latest text: ${latest}`,
    );
    expect(field).toHaveValue(draft);

    await user.keyboard("{Enter}");
    expect(field).toBeInTheDocument();

    fireEvent.change(field, { target: { value: original } });
    await user.click(apply);

    const item = await screen.findByRole("checkbox", { name: original });

    expect(item).toBeChecked();
  });

  it("keeps an untouched draft from replacing a newer edit", async () => {
    const { services, field } = await openEditor();
    const latest = "Record the time of the last keepalive.";

    const remote = await call(todoPath, {
      method: "PATCH",
      body: { text: latest, version: 1 },
    });

    expect(remote.status).toBe(200);
    await services.queryClient.invalidateQueries({
      queryKey: issueKeys.detail("PLAT-31"),
    });

    const apply = await screen.findByRole("button", { name: "Apply draft" });

    expect(apply).toBeDisabled();
    expect(field).toHaveValue(original);
  });

  it("asks before discarding a draft with Escape", async () => {
    const { user, trigger, field } = await openEditor();

    fireEvent.change(field, { target: { value: "Unsaved timing notes" } });
    await user.keyboard("{Escape}");

    const question = await screen.findByRole("alertdialog", {
      name: "Discard your changes to this to-do?",
    });

    expect(question).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Discard" }));

    expect(screen.getByRole("checkbox", { name: original })).toBeVisible();
    expect(trigger).toHaveFocus();
  });

  it("offers no edit controls to a viewer", async () => {
    await renderApp(issuePath, { persona: "viewer" });
    await expect(
      screen.findByRole("checkbox", { name: original }),
    ).resolves.toBeDisabled();
    expect(
      screen.queryByRole("button", { name: /Edit to-do/u }),
    ).not.toBeInTheDocument();
  });
});
