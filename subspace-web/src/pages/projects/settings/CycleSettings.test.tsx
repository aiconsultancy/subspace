import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { http, HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import { projects, saveProject } from "@/mocks/handlers/project-store.ts";
import { problem } from "@/mocks/http.ts";
import { call, send } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

const endpoint = "/projects/PLAT/cycle-settings";
const path = "/projects/PLAT/settings";

const active = {
  enabled: true,
  version: 1,
  startDay: "monday",
  cyclesAhead: 2,
  lengthWeeks: 2,
  carryOver: true,
};

const save = () => screen.getByRole("button", { name: "Save cycle settings" });
const select = (name: string) => screen.getByRole("combobox", { name });

function platform() {
  const project = projects.find((item) => item.key === "PLAT");

  if (!project) throw new Error("Missing PLAT fixture.");

  return project;
}

async function open() {
  const user = userEvent.setup();
  const { services } = await renderApp(path);
  const panel = await screen.findByRole("region", { name: "Issue cycles" });

  return { user, panel, services };
}

describe("project cycles", () => {
  it("keeps estimates available when an older API omits cycles", async () => {
    const { cycleSettings: _cycles, ...project } = platform();
    server.use(
      http.get("*/api/v1/projects/PLAT", () => HttpResponse.json(project)),
    );
    await renderApp(path);
    await screen.findByRole("region", { name: "Issue estimates" });
    expect(screen.queryByRole("region", { name: "Issue cycles" })).toBeNull();
  });

  it("shows the disabled defaults", async () => {
    await open();
    expect(save()).toBeDisabled();
    expect(select("Start day")).toBeDisabled();
    expect(select("Start day")).toHaveDisplayValue("Monday");
    expect(select("Length (weeks)")).toHaveValue("2");
    expect(select("Cycles ahead")).toHaveValue("2");
  });

  it("offers only valid weekdays, lengths and counts", async () => {
    const { user } = await open();
    await user.selectOptions(select("Schedule cycles"), "On");
    expect(within(select("Start day")).getAllByRole("option")).toHaveLength(7);
    expect(
      within(select("Length (weeks)")).getAllByRole("option"),
    ).toHaveLength(8);
    expect(within(select("Cycles ahead")).getAllByRole("option")).toHaveLength(
      4,
    );
  });

  it("saves all settings and explains what happens to unfinished issues", async () => {
    const { user, panel } = await open();
    await user.selectOptions(select("Schedule cycles"), "On");
    await user.selectOptions(select("Start day"), "Sunday");
    await user.selectOptions(select("Length (weeks)"), "8");
    await user.selectOptions(select("Cycles ahead"), "4");
    await user.selectOptions(select("Unfinished issues"), "Remove from cycle");
    expect(panel).toHaveTextContent(
      "Unfinished issues stay open without a cycle",
    );
    await expect(axe(panel)).resolves.toHaveNoViolations();
    await user.click(save());
    await within(panel).findByText(/Cycle settings saved/u);
    expect(save()).toBeDisabled();
    expect((await call("/projects/PLAT")).body).toMatchObject({
      version: 2,
      cycleSettings: {
        enabled: true,
        startDay: "sunday",
        lengthWeeks: 8,
        cyclesAhead: 4,
        carryOver: false,
      },
    });
  });

  it.each([
    ["PLAT", "viewer"],
    ["PLAT", "contributor"],
    ["LEG", "admin"],
  ] as const)(
    "shows only the saved schedule in %s for %s",
    async (key, persona) => {
      await renderApp(`/projects/${key}/settings`, { persona });
      const panel = await screen.findByRole("region", { name: "Issue cycles" });
      expect(panel).toHaveTextContent("Off · Monday · 2 weeks");
      expect(within(panel).queryByRole("combobox")).toBeNull();
      expect(within(panel).queryByRole("button")).toBeNull();
    },
  );

  it.each([
    ["Schedule cycles", "Off", "Turn off cycles", 2],
    ["Cycles ahead", "1", "Remove cycles", 1],
  ] as const)(
    "requires confirmation before changing %s releases work",
    async (name, value, confirm, removed) => {
      await send("PUT", endpoint, active);
      const { user, panel } = await open();
      await user.selectOptions(select(name), value);
      await user.click(save());
      expect(screen.getByRole("alertdialog")).toHaveTextContent(
        "lose their cycle assignments",
      );
      await user.click(screen.getByRole("button", { name: "Cancel" }));
      expect((await call("/projects/PLAT")).body).toMatchObject({ version: 2 });
      await user.click(save());
      await user.click(screen.getByRole("button", { name: confirm }));
      await within(panel).findByText(/Cycle settings saved/u);
      expect(panel).toHaveTextContent(`Removed ${removed}`);
      expect((await call("/projects/PLAT")).body).toMatchObject({ version: 3 });
    },
  );

  it("reports released issues from the server when turning cycles off", async () => {
    await send("PUT", endpoint, active);
    const { user, panel } = await open();
    const project = platform();
    server.use(
      http.put("*/api/v1" + endpoint, () =>
        HttpResponse.json({
          project: saveProject(project, {
            cycleSettings: { ...project.cycleSettings, enabled: false },
          }),
          changes: {
            cyclesCreated: 0,
            cyclesRedated: 0,
            cyclesRemoved: 2,
            issuesReleased: 7,
          },
        }),
      ),
    );
    await user.selectOptions(select("Schedule cycles"), "Off");
    await user.click(save());
    await user.click(screen.getByRole("button", { name: "Turn off cycles" }));
    await within(panel).findByText(/Cycle settings saved/u);
    expect(panel).toHaveTextContent("Issues released 7");
  });

  it("refreshes on conflict and reapplies only the edited settings after review", async () => {
    await send("PUT", endpoint, active);
    const { user, panel } = await open();
    await user.selectOptions(select("Start day"), "Friday");
    await send("PUT", endpoint, {
      ...active,
      version: 2,
      lengthWeeks: 4,
      startDay: "tuesday",
    });
    await user.click(save());

    const keep = await screen.findByRole("button", {
      name: "Keep my cycle edits",
    });

    expect(panel).toHaveTextContent("Tuesday · 4 weeks");
    expect(select("Start day")).toHaveValue("friday");
    expect(save()).toBeDisabled();
    await user.click(keep);
    expect((await call("/projects/PLAT")).body).toMatchObject({ version: 3 });
    await user.click(save());
    await within(panel).findByText(/Cycle settings saved/u);
    expect((await call("/projects/PLAT")).body).toMatchObject({
      version: 4,
      cycleSettings: { startDay: "friday", lengthWeeks: 4 },
    });
  });

  it("blocks resubmission when the conflict refresh fails and keeps the draft for reload", async () => {
    const { user } = await open();
    await user.selectOptions(select("Schedule cycles"), "On");
    await user.selectOptions(select("Length (weeks)"), "6");
    await send("PUT", endpoint, { ...active, startDay: "wednesday" });
    server.use(
      http.get("*/api/v1/projects/PLAT", () => problem(503, "Offline")),
    );
    await user.click(save());

    const reload = await screen.findByRole("button", {
      name: "Reload schedule",
    });

    expect(save()).toBeDisabled();
    server.resetHandlers();
    await user.click(reload);
    await user.click(
      await screen.findByRole("button", { name: "Keep my cycle edits" }),
    );
    expect(select("Length (weeks)")).toHaveValue("6");
    expect(select("Start day")).toHaveValue("wednesday");
    expect((await call("/projects/PLAT")).body).toMatchObject({ version: 2 });
  });

  it("closes a pending confirmation on a background project change", async () => {
    await send("PUT", endpoint, active);
    const { user, services } = await open();
    await user.selectOptions(select("Schedule cycles"), "Off");
    await user.click(save());
    expect(screen.getByRole("alertdialog")).toBeVisible();
    await send("PUT", endpoint, { ...active, version: 2, cyclesAhead: 3 });
    await act(async () => {
      await services.queryClient.invalidateQueries();
    });

    const keep = await screen.findByRole("button", {
      name: "Keep my cycle edits",
    });

    expect(screen.queryByRole("alertdialog")).toBeNull();
    await user.click(keep);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await user.click(save());
    expect(screen.getByRole("alertdialog")).toBeVisible();
  });

  it("shows field errors beside the draft and allows discard", async () => {
    const { user } = await open();
    server.use(
      http.put("*/api/v1" + endpoint, () =>
        problem(422, "Invalid", {
          errors: { startDay: ["Choose another weekday."] },
        }),
      ),
    );
    await user.selectOptions(select("Schedule cycles"), "On");
    await user.click(save());
    await screen.findByRole("alert");
    expect(select("Start day")).toHaveAccessibleDescription(
      "Choose another weekday.",
    );
    await user.click(
      screen.getByRole("button", { name: "Discard cycle edits" }),
    );
    expect(select("Schedule cycles")).toHaveDisplayValue("Off");
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
