import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { http, HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import { projects } from "@/mocks/fixtures/projects.ts";
import { call, send } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

import type { WorkflowState } from "@/integrations/issues/types.ts";

const path = "/projects/PLAT/settings";
const button = (name: string) => screen.getByRole("button", { name });
const nameInput = () => screen.findByRole("textbox", { name: "Project name" });

describe("project settings", () => {
  it("opens settings from the overview, saves changed fields and leaves unrelated settings alone", async () => {
    const user = userEvent.setup();
    const { container } = await renderApp("/projects/PLAT");
    await user.click(await screen.findByRole("link", { name: "Settings" }));
    const name = await nameInput();
    await user.clear(name);
    await user.type(name, "New platform");
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Status" }),
      "paused",
    );
    await user.clear(screen.getByRole("textbox", { name: "Description" }));
    await user.click(button("Save details"));
    await expect(
      screen.findByText("Project details saved."),
    ).resolves.toBeVisible();
    expect((await call("/projects/PLAT")).body).toMatchObject({
      name: "New platform",
      status: "paused",
      description: null,
      version: 2,
      estimateScale: "notUsed",
    });
    expect(
      screen.getByRole("link", { name: "Initiative access" }),
    ).toHaveAttribute(
      "href",
      expect.stringContaining("/admin/access?initiative="),
    );
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("keeps a stale draft, waits for review and resubmits only the edited fields on the current version", async () => {
    const user = userEvent.setup();
    await renderApp(path);
    const name = await nameInput();
    await user.clear(name);
    await user.type(name, "My name");
    await send("PUT", "/projects/PLAT", {
      name: "Another name",
      priority: 4,
      version: 1,
    });
    await user.click(button("Save details"));
    const keep = await screen.findByRole("button", { name: "Keep my edits" });
    expect(button("Save details")).toBeDisabled();
    expect(name).toHaveValue("My name");
    expect((await call("/projects/PLAT")).body).toMatchObject({
      version: 2,
      name: "Another name",
    });
    await user.click(keep);
    await user.click(button("Save details"));
    await expect(
      screen.findByText("Project details saved."),
    ).resolves.toBeVisible();
    expect((await call("/projects/PLAT")).body).toMatchObject({
      version: 3,
      name: "My name",
      priority: 4,
    });
  });

  it("requires a replacement and moves affected issues when removing a state", async () => {
    const user = userEvent.setup();
    await renderApp(path);
    await user.click(
      await screen.findByRole("button", { name: "Remove In review" }),
    );
    expect(button("Remove state")).toBeDisabled();

    const select = screen.getByRole("combobox", {
      name: "Replacement for In review",
    });

    expect(
      within(select).queryByRole("option", { name: "In review" }),
    ).toBeNull();
    await user.selectOptions(select, "In progress");
    await user.click(button("Remove state"));
    await screen.findByText("Workflow saved.");
    expect(screen.queryByRole("button", { name: "Edit In review" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Remove In progress" }),
    ).toBeNull();
    expect((await call("/issues/PLAT-3")).body).toMatchObject({
      state: { name: "In progress" },
    });
  });

  it("adds a state and makes it the default", async () => {
    const user = userEvent.setup();
    await renderApp(path);
    await user.click(await screen.findByRole("button", { name: "Add state" }));
    await user.type(
      screen.getByRole("textbox", { name: "State name" }),
      "Submitted",
    );
    await user.selectOptions(
      screen.getByRole("combobox", { name: "State type" }),
      "triage",
    );
    await user.click(
      screen.getByRole("checkbox", { name: "Default for new issues" }),
    );
    await user.click(button("Save state"));
    await expect(
      screen.findByRole("button", { name: "Edit Submitted" }),
    ).resolves.toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Remove Submitted" }),
    ).toBeNull();
    expect(button("Remove Triage")).toBeEnabled();
  });

  it("restores an archived project from the projects list and can archive it again", async () => {
    const user = userEvent.setup();
    await renderApp("/projects");
    await user.click(
      await screen.findByRole("button", { name: "Archived projects" }),
    );
    await user.click(
      screen.getByRole("link", { name: "Legacy importer · LEG" }),
    );

    for (const action of ["Restore project", "Archive project"]) {
      await user.click(await screen.findByRole("button", { name: action }));
      await user.click(
        within(await screen.findByRole("alertdialog")).getByRole("button", {
          name: action,
        }),
      );
    }

    await expect(
      screen.findByRole("button", { name: "Restore project" }),
    ).resolves.toBeVisible();
    await expect(nameInput()).resolves.toBeDisabled();
    expect((await call("/projects/LEG")).body).toMatchObject({
      version: 3,
      archived: true,
    });
  });

  it.each(["viewer", "contributor"] as const)(
    "shows read-only settings to a %s who is not the lead",
    async (persona) => {
      await renderApp(path, { persona });
      await expect(nameInput()).resolves.toBeDisabled();
      expect(screen.queryByRole("button", { name: "Save details" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Add state" })).toBeNull();
      expect(
        screen.queryByRole("button", { name: "Archive project" }),
      ).toBeNull();
    },
  );

  it("honours an explicit capability denial even for administrators", async () => {
    server.use(
      http.get("*/api/v1/projects/PLAT", () =>
        HttpResponse.json({
          ...projects[0],
          access: { canManageSettings: false, canEditWork: true },
        }),
      ),
    );
    await renderApp(path);
    await expect(nameInput()).resolves.toBeDisabled();
    expect(
      screen.queryByRole("button", { name: "Archive project" }),
    ).toBeNull();
  });

  it("lets a lead edit the workflow but keeps scoped archive restricted", async () => {
    await renderApp("/projects/MOB/settings", { persona: "contributor" });
    await waitFor(() => {
      expect(button("Add state")).toBeEnabled();
    });
    expect(
      screen.queryByRole("button", { name: "Archive project" }),
    ).toBeNull();
  });

  it("enables settings from an explicit grant when the person is not the lead", async () => {
    server.use(
      http.get("*/api/v1/projects/PLAT", () =>
        HttpResponse.json({
          ...projects[0],
          access: { canManageSettings: true, canEditWork: true },
        }),
      ),
    );
    await renderApp(path, { persona: "contributor" });
    await expect(nameInput()).resolves.toBeEnabled();
    await expect(
      screen.findByRole("button", { name: "Add state" }),
    ).resolves.toBeEnabled();
    expect(
      screen.queryByRole("button", { name: "Archive project" }),
    ).toBeNull();
  });

  it("lets a project lead restore in organisation mode", async () => {
    const user = userEvent.setup();
    await send("POST", "/projects/MOB/archive", { version: 1 });
    await renderApp("/projects/MOB/settings", {
      persona: "contributor",
      api: "organisation",
    });
    await user.click(
      await screen.findByRole("button", { name: "Restore project" }),
    );
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Restore project",
      }),
    );
    await expect(
      screen.findByRole("button", { name: "Archive project" }),
    ).resolves.toBeEnabled();
    expect((await call("/projects/MOB")).body).toMatchObject({
      archived: false,
      version: 3,
    });
  });

  it("keeps a workflow draft across a conflict and preserves another change on the next save", async () => {
    const user = userEvent.setup();
    await renderApp(path);
    await user.click(
      await screen.findByRole("button", { name: "Edit In review" }),
    );
    expect(
      screen.getByRole("combobox", { name: "State type" }),
    ).toHaveDisplayValue("Started");
    const state = screen.getByRole("textbox", { name: "State name" });
    await user.clear(state);
    await user.type(state, "Reviewing");
    await send("PUT", "/projects/PLAT", { name: "New name", version: 1 });
    await user.click(button("Save state"));
    await waitFor(() => {
      expect(button("Keep my edits")).toBeEnabled();
    });
    expect(button("Save state")).toBeDisabled();
    await user.click(button("Keep my edits"));
    await user.click(button("Save state"));
    await expect(
      screen.findByRole("button", { name: "Edit Reviewing" }),
    ).resolves.toBeVisible();
    expect((await call("/projects/PLAT")).body).toMatchObject({
      version: 3,
      name: "New name",
    });
  });

  it("reloads the workflow when returning to settings with a fresh cache", async () => {
    const user = userEvent.setup();
    await renderApp(path);
    await screen.findByRole("button", { name: "Edit In review" });
    await user.click(screen.getByRole("link", { name: "Overview" }));
    await screen.findByRole("heading", { level: 2, name: "Platform API" });
    const link = screen.getByRole("link", { name: "Settings" });
    const endpoint = "/projects/PLAT/workflow-states";
    const { body } = await call<{ items: WorkflowState[] }>(endpoint);
    await send("PUT", endpoint, {
      version: 1,
      states: body.items.map(({ id, type, name, isDefault }) => ({
        id,
        type,
        isDefault,
        name: name.replaceAll("In review", "Checking"),
      })),
    });
    await user.click(link);
    await expect(
      screen.findByRole("button", { name: "Edit Checking" }),
    ).resolves.toBeEnabled();
    expect(screen.queryByRole("button", { name: "Edit In review" })).toBeNull();
  });
});
