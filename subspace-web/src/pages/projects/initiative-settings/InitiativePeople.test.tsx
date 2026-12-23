import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { assert, describe, expect, it } from "vitest";

import { initiativeKeys } from "@/integrations/initiatives/keys.ts";
import { initiativeIds, people } from "@/mocks/fixtures/people.ts";
import {
  applyMockInitiativeEdit,
  mockInitiativeDetail,
  setMockStakeholders,
} from "@/mocks/handlers/admin.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

const platform = initiativeIds.platform;
const mobile = initiativeIds.mobile;
const path = (id = platform as string) => `/projects?initiative=${id}`;
const endpoint = `/api/v1/initiatives/${platform}`;

type User = ReturnType<typeof userEvent.setup>;

async function openPeople(user: User) {
  await user.click(
    await screen.findByRole("button", { name: "Initiative settings" }),
  );

  return within(screen.getByRole("region", { name: "People" }));
}

async function startTransfer(user: User, id = people.rui.id as string) {
  const owner = await screen.findByRole("combobox", { name: "New owner" });
  await waitFor(() => expect(owner).toBeEnabled());
  await user.selectOptions(owner, id);
  await user.click(screen.getByRole("button", { name: "Transfer ownership" }));

  return within(screen.getByRole("alertdialog"));
}

describe("initiative people", () => {
  it("limits the scoped owner picker and confirms before sending only owner and version", async () => {
    const user = userEvent.setup();
    const writes: unknown[] = [];
    server.use(
      http.patch(`*${endpoint}`, async ({ request }) => {
        writes.push(await request.clone().json());
      }),
    );
    const { container } = await renderApp(path());
    const panel = await openPeople(user);
    const select = panel.getByRole("combobox", { name: "New owner" });
    await waitFor(() => expect(select).toBeEnabled());
    expect(
      within(select).queryByRole("option", { name: people.ada.displayName }),
    ).toBeNull();
    expect(
      within(select).queryByRole("option", { name: people.lynx.displayName }),
    ).toBeNull();
    await expect(axe(container)).resolves.toHaveNoViolations();

    const dialog = await startTransfer(user);
    await user.click(dialog.getByRole("button", { name: "Cancel" }));
    expect(writes).toStrictEqual([]);

    const version = mockInitiativeDetail(platform)?.version;
    await user.click(panel.getByRole("button", { name: "Transfer ownership" }));
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Transfer ownership",
      }),
    );
    await panel.findByText(people.rui.displayName, { selector: "p" });
    expect(writes).toStrictEqual([{ ownerId: people.rui.id, version }]);
  });

  it("keeps a stale owner selection and requires review and a new confirmation", async () => {
    const user = userEvent.setup();
    await renderApp(path());
    const panel = await openPeople(user);
    const dialog = await startTransfer(user);
    applyMockInitiativeEdit(platform, { ownerId: people.tom.id });
    await user.click(
      dialog.getByRole("button", { name: "Transfer ownership" }),
    );
    const keep = await panel.findByRole("button", { name: "Keep my edits" });
    expect(panel.getByRole("combobox", { name: "New owner" })).toHaveValue(
      people.rui.id,
    );
    expect(
      panel.getByRole("button", { name: "Transfer ownership" }),
    ).toBeDisabled();
    expect(mockInitiativeDetail(platform)?.ownerId).toBe(people.tom.id);

    await user.click(keep);
    await user.click(panel.getByRole("button", { name: "Transfer ownership" }));
    const retry = within(screen.getByRole("alertdialog"));
    await user.click(retry.getByRole("button", { name: "Transfer ownership" }));
    await panel.findByText(people.rui.displayName, { selector: "p" });
  });

  it("removes the settings when an organisation-mode owner transfers ownership", async () => {
    const user = userEvent.setup();
    await renderApp(path(mobile), { persona: "owner", api: "organisation" });
    await openPeople(user);

    const dialog = await startTransfer(user, people.lynx.id);
    await user.click(
      dialog.getByRole("button", { name: "Transfer ownership" }),
    );

    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Initiative settings" }),
      ).toBeNull(),
    );
    expect(mockInitiativeDetail(mobile)?.ownerId).toBe(people.lynx.id);
  });

  it("removes an open stakeholder editor when permissions change on refresh", async () => {
    const user = userEvent.setup();

    const { services } = await renderApp(path(mobile), {
      persona: "owner",
      api: "organisation",
    });

    const panel = await openPeople(user);
    await user.click(panel.getByRole("button", { name: "Add stakeholder" }));
    expect(panel.getByRole("form", { name: "Add stakeholder" })).toBeVisible();

    applyMockInitiativeEdit(mobile, { ownerId: people.tom.id });
    await act(async () =>
      services.queryClient.invalidateQueries({
        queryKey: initiativeKeys.detail(mobile),
      }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("form", { name: "Add stakeholder" }),
      ).toBeNull(),
    );
    expect(
      screen.queryByRole("button", { name: "Initiative settings" }),
    ).toBeNull();
  });

  it("adds, edits and removes a stakeholder, with validation and removal confirmation", async () => {
    const user = userEvent.setup();
    const { container } = await renderApp(path());
    const panel = await openPeople(user);
    await user.click(panel.getByRole("button", { name: "Add stakeholder" }));
    const add = within(panel.getByRole("form", { name: "Add stakeholder" }));
    const save = add.getByRole("button", { name: "Save stakeholder" });
    await user.type(add.getByRole("textbox", { name: "Name" }), "Alex Vale");
    await user.type(add.getByRole("textbox", { name: "Role" }), "Design lead");
    await user.click(save);
    expect(add.getByRole("alert")).toHaveTextContent(
      "Enter at least one Slack or Teams handle.",
    );
    await expect(axe(container)).resolves.toHaveNoViolations();
    await user.type(
      add.getByRole("textbox", { name: "Slack handle" }),
      "@alex",
    );
    await user.selectOptions(
      add.getByRole("combobox", { name: "Linked person (optional)" }),
      people.tom.id,
    );
    await user.click(save);

    await user.click(
      await panel.findByRole("button", { name: "Edit Alex Vale" }),
    );
    const edit = within(panel.getByRole("form", { name: "Edit stakeholder" }));
    expect(
      edit.getByRole("combobox", { name: "Linked person (optional)" }),
    ).toHaveValue(people.tom.id);
    await user.clear(edit.getByRole("textbox", { name: "Role" }));
    await user.type(
      edit.getByRole("textbox", { name: "Role" }),
      "Product lead",
    );
    await user.click(edit.getByRole("button", { name: "Save stakeholder" }));
    await panel.findByText("Product lead");

    const remove = panel.getByRole("button", { name: "Remove Alex Vale" });
    await user.click(remove);
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Cancel",
      }),
    );
    expect(remove).toBeVisible();

    await user.click(remove);
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Remove stakeholder",
      }),
    );
    await waitFor(() => expect(remove).not.toBeInTheDocument());
  });

  it("keeps a conflicting stakeholder draft without sending an edit", async () => {
    const user = userEvent.setup();
    const writes: string[] = [];
    server.use(
      http.patch(`*${endpoint}/stakeholders/:id`, ({ request }) => {
        writes.push(request.url);
      }),
    );
    await renderApp(path());
    const panel = await openPeople(user);

    const stakeholder = mockInitiativeDetail(platform)?.stakeholders.find(
      ({ name }) => name === "Jordan Lee",
    );

    assert(stakeholder);

    await user.click(panel.getByRole("button", { name: "Edit Jordan Lee" }));
    const field = panel.getByRole("textbox", { name: "Role" });
    await user.clear(field);
    await user.type(field, "Draft role");

    setMockStakeholders(platform, [
      { ...stakeholder, role: "Concurrent role" },
    ]);
    const save = panel.getByRole("button", { name: "Save stakeholder" });
    await user.click(save);

    await panel.findByText("Concurrent role");
    expect(field).toHaveValue("Draft role");
    expect(save).toBeDisabled();
    expect(writes).toStrictEqual([]);
  });

  it("prevents a denied stakeholder write from being retried on stale permissions", async () => {
    const user = userEvent.setup();
    await renderApp(path());
    const panel = await openPeople(user);
    server.use(
      http.delete(
        `*${endpoint}/stakeholders/:id`,
        () => new HttpResponse(null, { status: 403 }),
      ),
    );
    await user.click(panel.getByRole("button", { name: "Remove Jordan Lee" }));
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Remove stakeholder",
      }),
    );

    await panel.findByText("You do not have permission to do that.");
    expect(
      panel.getByRole("button", { name: "Remove Jordan Lee" }),
    ).toBeDisabled();
    expect(
      panel.getByRole("button", { name: "Add stakeholder" }),
    ).toBeDisabled();
  });
});
