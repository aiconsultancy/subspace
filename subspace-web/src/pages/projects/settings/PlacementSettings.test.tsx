import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { http, HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import { initiativeIds } from "@/mocks/fixtures/people.ts";
import { applyMockInitiativeEdit } from "@/mocks/handlers/admin.ts";
import { call, send } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

const endpoint = "/projects/MOB";
const path = endpoint + "/settings";
const assignment = endpoint + "/initiative";
const destination = () => screen.getByRole("combobox", { name: "Destination" });

async function choose(user: ReturnType<typeof userEvent.setup>, name: string) {
  await screen.findByRole("option", { name });
  await user.selectOptions(destination(), name);
  await user.click(
    screen.getByRole("button", {
      name: name === "No initiative" ? "Detach project" : "Move project",
    }),
  );
}

async function confirm(
  user: ReturnType<typeof userEvent.setup>,
  name = "Move project",
) {
  await user.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", {
      name,
    }),
  );
}

describe("project initiative", () => {
  it("shows a neutral heading while the initiative list loads", async () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    server.use(
      http.get("*/api/v1/initiatives", async () => {
        await promise;
      }),
    );
    await renderApp(path);
    await screen.findByRole("heading", {
      name: "Project initiative · Loading…",
    });
    expect(destination()).toBeDisabled();
    resolve();
    await expect(
      screen.findByRole("heading", {
        name: "Project initiative · Mobile client",
      }),
    ).resolves.toBeVisible();
  });

  it("keeps a stale detach choice visible and disabled if another editor detached the project first", async () => {
    const user = userEvent.setup();
    await renderApp(path);
    await choose(user, "No initiative");
    await send("PUT", assignment, { version: 1, initiativeId: null });
    await confirm(user, "Detach project");
    await screen.findByText(/Someone else changed/);
    expect(destination()).toHaveDisplayValue("Unavailable — choose another");
    expect(screen.getByRole("button", { name: "Move project" })).toBeDisabled();
    expect((await call(endpoint)).body).toMatchObject({
      version: 2,
      initiativeId: null,
    });
  });

  it("requires a selection and confirmation before changing the project", async () => {
    const user = userEvent.setup();
    const { container } = await renderApp(path);
    await screen.findByRole("option", { name: "Platform launch" });
    expect(screen.getByRole("button", { name: "Move project" })).toBeDisabled();
    await expect(axe(container)).resolves.toHaveNoViolations();
    await choose(user, "No initiative");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect((await call(endpoint)).body).toMatchObject({
      version: 1,
      initiativeId: initiativeIds.mobile,
    });
  });

  it("uses only the selected initiative and version, then refreshes navigation and preserves linked repositories", async () => {
    const user = userEvent.setup();
    const writes: unknown[] = [];
    await send("PUT", endpoint + "/repositories", {
      version: 1,
      repositories: ["example/mobile"],
    });
    server.use(
      http.put("*/api/v1" + assignment, async ({ request }) => {
        writes.push(await request.clone().json());
      }),
    );
    await renderApp(path);
    await choose(user, "Platform launch / Payments");
    expect(writes).toStrictEqual([]);
    await confirm(user);
    await screen.findByText("Project initiative updated.");
    expect(writes).toStrictEqual([
      { initiativeId: initiativeIds.payments, version: 2 },
    ]);
    expect(
      screen.getByRole("link", { name: "Initiative access" }),
    ).toHaveAttribute("href", expect.stringContaining(initiativeIds.payments));
    await expect(
      screen.findByRole("checkbox", { name: "example/mobile" }),
    ).resolves.toBeChecked();
    expect((await call(endpoint)).body).toMatchObject({
      key: "MOB",
      version: 3,
      initiativeId: initiativeIds.payments,
    });
  });

  it("lets a lead detach and reassign a project in organisation mode", async () => {
    const user = userEvent.setup();
    await renderApp(path, { persona: "contributor", api: "organisation" });
    await choose(user, "No initiative");
    await confirm(user, "Detach project");
    await screen.findByText("Project initiative updated.");
    expect((await call(endpoint)).body).toMatchObject({
      initiativeId: null,
      version: 2,
    });
    expect(
      within(destination()).queryByRole("option", { name: "No initiative" }),
    ).toBeNull();
    await choose(user, "Mobile client");
    await confirm(user);
    await screen.findByText("Project initiative updated.");
    expect((await call(endpoint)).body).toMatchObject({
      initiativeId: initiativeIds.mobile,
      version: 3,
    });
  });

  it("keeps the selection after a conflict and asks again on the current version", async () => {
    const user = userEvent.setup();
    await renderApp(path);
    await choose(user, "Platform launch");
    await send("PUT", assignment, {
      version: 1,
      initiativeId: initiativeIds.research,
    });
    await confirm(user);
    await screen.findByText(/Someone else changed/);
    expect(destination()).toHaveValue(initiativeIds.platform);
    expect(
      screen.getByRole("heading", { name: "Project initiative · Research" }),
    ).toBeVisible();
    expect((await call(endpoint)).body).toMatchObject({
      version: 2,
      initiativeId: initiativeIds.research,
    });
    await user.click(screen.getByRole("button", { name: "Move project" }));
    await confirm(user);
    await screen.findByText("Project initiative updated.");
    expect((await call(endpoint)).body).toMatchObject({
      version: 3,
      initiativeId: initiativeIds.platform,
    });
  });

  it("removes settings when the read after a successful move denies access", async () => {
    const user = userEvent.setup();
    await renderApp(path);
    await choose(user, "Research");
    server.use(
      http.get(
        "*/api/v1" + endpoint,
        () => new HttpResponse(null, { status: 403 }),
      ),
    );
    await confirm(user);
    await screen.findByRole("heading", { name: "Not allowed" });
    expect(screen.queryByRole("combobox", { name: "Destination" })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "Project name" })).toBeNull();
  });

  it("removes the controls when the project is no longer readable", async () => {
    const user = userEvent.setup();
    await renderApp(path);
    await choose(user, "No initiative");
    server.use(
      http.put(
        "*/api/v1" + assignment,
        () => new HttpResponse(null, { status: 403 }),
      ),
      http.get(
        "*/api/v1" + endpoint,
        () => new HttpResponse(null, { status: 404 }),
      ),
    );
    await confirm(user, "Detach project");
    await screen.findByRole("heading", { name: "Project not found" });
    expect(screen.queryByRole("combobox", { name: "Destination" })).toBeNull();
    expect(
      screen.queryByRole("link", { name: "Initiative access" }),
    ).toBeNull();
  });

  it("excludes completed, archived and current initiatives and refuses a destination that closes before confirmation", async () => {
    const user = userEvent.setup();
    applyMockInitiativeEdit(initiativeIds.platform, { status: "completed" });
    applyMockInitiativeEdit(initiativeIds.payments, { archived: true });
    await renderApp(path);
    await screen.findByRole("option", { name: "Research" });
    expect(
      within(destination())
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toStrictEqual(["Choose an initiative", "Research", "No initiative"]);
    await choose(user, "Research");
    applyMockInitiativeEdit(initiativeIds.research, { status: "canceled" });
    await confirm(user);
    await screen.findByText("Select an active or planned initiative.");
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Move project" }),
      ).toBeDisabled(),
    );
    expect((await call(endpoint)).body).toMatchObject({ version: 1 });
  });

  it("keeps the project in place while named approvers are configured", async () => {
    await renderApp("/projects/PLAT/settings");
    await screen.findByText(/Clear named approvers/);
    expect(screen.queryByRole("combobox", { name: "Destination" })).toBeNull();
  });

  it("hides placement for a scoped project lead", async () => {
    await renderApp(path, { persona: "contributor" });
    await screen.findByRole("button", { name: "Save details" });
    expect(screen.queryByRole("combobox", { name: "Destination" })).toBeNull();
  });
});
