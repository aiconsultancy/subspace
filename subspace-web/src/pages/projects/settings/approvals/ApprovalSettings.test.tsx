import { screen, within, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { http, HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import { people } from "@/mocks/fixtures/people.ts";
import { problem } from "@/mocks/http.ts";
import { call, send } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

const path = "/projects/PLAT/settings";
const endpoint = "/projects/PLAT";
const retired = "00000000-0000-4000-8000-000000000953";

const saveButton = () =>
  screen.getByRole("button", { name: "Save approval settings" });

const kind = () => screen.getByRole("combobox", { name: "Document type" });

const human = () =>
  screen.getByRole("checkbox", { name: "Require human approval" });

const method = () => screen.getByRole("combobox", { name: "Who must approve" });

async function ready() {
  await waitFor(() => {
    expect(method()).toBeEnabled();
  });
}

async function save(user: ReturnType<typeof userEvent.setup>) {
  await user.click(saveButton());
  await screen.findByText("Approval settings saved.");
}

describe("document approvals", () => {
  it("round trips duplicate models, reasoning and the frontend-only rule with multiple approvers", async () => {
    const user = userEvent.setup();
    await renderApp(path);
    await ready();
    expect(human()).not.toBeChecked();
    await user.selectOptions(method(), "all");
    await user.click(screen.getByRole("button", { name: "Move model 2 up" }));
    await save(user);
    expect((await call(endpoint)).body).toMatchObject({
      version: 2,
      requireFrontendDesignApproval: true,
      requiredHumanApprovalTypes: ["spec", retired],
      humanApprovalApprovers: { spec: people.rui.id },
      humanApprovalRules: {
        design: {
          mode: "all",
          approvers: [people.ada.id, people.rui.id],
        },
      },
    });
    expect((await call(endpoint + "/review-requirements")).body).toMatchObject({
      version: 2,
      kinds: {
        design: [
          { model: "Example reviewer", reasoning: null },
          { model: "Example reviewer", reasoning: "high" },
        ],
        spec: [{ model: "Example planner", reasoning: "medium" }],
        requirements: [],
        general: [{ model: "Example reviewer", reasoning: null }],
      },
    });
    await expect(
      axe(screen.getByRole("region", { name: "Document approvals" })),
    ).resolves.toHaveNoViolations();
  });

  it("switches between a group rule and a named approver without retaining both", async () => {
    const user = userEvent.setup();
    await renderApp(path);
    await ready();
    await user.selectOptions(method(), "single");
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Named approver" }),
      people.rui.id,
    );
    await save(user);
    expect((await call(endpoint)).body).toMatchObject({
      humanApprovalApprovers: { design: people.rui.id, spec: people.rui.id },
    });
    expect((await call(endpoint)).body).toHaveProperty(
      "humanApprovalRules",
      {},
    );
    await user.selectOptions(method(), "any");
    await user.click(
      screen.getByRole("checkbox", { name: people.ada.displayName }),
    );
    await save(user);
    expect((await call(endpoint)).body).toHaveProperty(
      "humanApprovalApprovers",
      { spec: people.rui.id },
    );
    expect((await call(endpoint)).body).toMatchObject({
      humanApprovalRules: {
        design: { mode: "any", approvers: [people.ada.id, people.rui.id] },
      },
    });
  });

  it("allows removing an existing retired requirement but prevents adding it again", async () => {
    const user = userEvent.setup();
    await renderApp(path);
    await ready();
    await user.selectOptions(kind(), "Handover (retired)");
    expect(human()).toBeChecked();
    await user.click(human());
    await save(user);
    expect(human()).toBeDisabled();
    expect((await call(endpoint)).body).toMatchObject({
      requiredHumanApprovalTypes: ["spec"],
    });
    await user.selectOptions(kind(), "Architecture");
    await user.click(human());
    await save(user);
    expect((await call(endpoint)).body).toMatchObject({
      requiredHumanApprovalTypes: [
        "spec",
        "00000000-0000-4000-8000-000000000951",
      ],
    });
  });

  it("keeps other model lists after an explicit conflict resolution", async () => {
    const user = userEvent.setup();
    await renderApp(path);
    await ready();
    await user.click(screen.getByRole("button", { name: "Add model" }));
    expect(saveButton()).toBeDisabled();
    await user.type(
      screen.getByRole("textbox", { name: "Model 3" }),
      "Another model",
    );
    await send("PUT", endpoint, {
      version: 1,
      name: "Updated name",
      reviewRequirements: {
        spec: [{ model: "New planner", reasoning: "max" }],
      },
    });
    await user.click(saveButton());

    const panel = within(
      screen.getByRole("region", { name: "Document approvals" }),
    );

    await waitFor(() => {
      expect(
        panel.getByRole("button", { name: "Keep my edits" }),
      ).toBeEnabled();
    });
    expect(saveButton()).toBeDisabled();
    await user.click(panel.getByRole("button", { name: "Keep my edits" }));
    await save(user);
    expect((await call(endpoint)).body).toMatchObject({
      version: 3,
      name: "Updated name",
    });
    expect((await call(endpoint + "/review-requirements")).body).toMatchObject({
      kinds: {
        spec: [{ model: "New planner", reasoning: "max" }],
        design: expect.arrayContaining([
          { model: "Another model", reasoning: null },
        ]),
      },
    });
  });

  it("keeps unavailable approvers when a model alone changes", async () => {
    server.use(
      http.get("*/api/v1/projects/PLAT/human-approval-candidates", () =>
        problem(403, "No initiative access."),
      ),
    );
    const user = userEvent.setup();
    await renderApp(path);
    await screen.findByRole("button", { name: "Refresh settings" });
    expect(method()).toBeDisabled();
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Reasoning 1" }),
      "max",
    );
    await save(user);
    expect((await call(endpoint)).body).toMatchObject({
      humanApprovalRules: {
        design: {
          mode: "any",
          approvers: [people.ada.id, people.rui.id],
          ruleVersion: "00000000-0000-4000-8000-000000000981",
        },
      },
    });
  });

  it("prevents a write while the policy and project versions disagree", async () => {
    server.use(
      http.get("*/api/v1/projects/PLAT/review-requirements", () =>
        HttpResponse.json({
          project: "PLAT",
          version: 2,
          kinds: { spec: [], design: [], requirements: [], general: [] },
        }),
      ),
    );
    await renderApp(path);
    await screen.findByRole("button", { name: "Refresh settings" });
    expect(human()).toBeDisabled();
    expect(saveButton()).toBeDisabled();
  });

  it("lets a viewer inspect current requirements without reading eligible approvers", async () => {
    let requests = 0;
    server.use(
      http.get("*/api/v1/projects/PLAT/human-approval-candidates", () => {
        requests += 1;

        return problem(403, "No access.");
      }),
    );
    await renderApp(path, { persona: "viewer" });
    await expect(
      screen.findByRole("textbox", { name: "Model 1" }),
    ).resolves.toHaveValue("Example reviewer");
    expect(human()).toBeDisabled();
    expect(
      screen.queryByRole("button", { name: "Save approval settings" }),
    ).toBeNull();
    expect(requests).toBe(0);
  });
});
