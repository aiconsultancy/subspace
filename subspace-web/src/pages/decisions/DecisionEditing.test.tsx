import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { people } from "@/mocks/fixtures/people.ts";
import {
  findReadable,
  saveRecord,
  toDetail,
} from "@/mocks/handlers/decisions-store.ts";
import { failNext } from "@/mocks/state.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

function fixture(reference: string) {
  const record = findReadable(reference);

  if (!record) throw new Error("Missing proposal fixture");

  return record;
}

const changed = "D-00035-PLAT";
const proposal = "D-00042-PLAT";
const approval = "D-00041-PLAT";
const custom = "Custom answer (required)";
const reason = "Reason for change (required)";

function field(name: string) {
  return screen.getByRole("textbox", { name });
}

function fill(name: string, value: string) {
  fireEvent.change(field(name), { target: { value } });
}

async function press(name: string) {
  await userEvent.click(await screen.findByRole("button", { name }));
}

function approvalFixture() {
  const original = fixture(approval);
  const rule = original.approvalProgress;

  if (!rule) throw new Error("Missing approval rule");

  return { original, rule };
}

describe("answering decisions", () => {
  it("validates a custom answer and saves it without an option", async () => {
    const { container } = await renderApp(`/decisions/${proposal}`);
    await userEvent.click(
      await screen.findByRole("radio", { name: "Custom answer" }),
    );
    await press("Answer");
    expect(field(custom)).toHaveFocus();
    fill(custom, "  Rotate every 14 days.  ");
    fill("Comment (optional)", "Trial period.");
    await expect(axe(container)).resolves.toHaveNoViolations();
    await press("Answer");
    await expect(
      screen.findByRole("heading", { name: "Custom answer" }),
    ).resolves.toBeVisible();
    expect(fixture(proposal)).toMatchObject({
      customAnswer: "Rotate every 14 days.",
      selectedOptionId: null,
      answerNotes: "Trial period.",
      status: "accepted",
    });
  });

  it("keeps the previous answer through a replacement and a reopening", async () => {
    const { container } = await renderApp(`/decisions/${changed}`);
    await press("Change answer");
    expect(field(custom)).toHaveValue(fixture(changed).customAnswer);
    await press("Save answer");
    expect(field(reason)).toHaveFocus();
    fill(reason, "Support legacy readers.");
    fill(custom, "Use offsets throughout.");
    await expect(axe(container)).resolves.toHaveNoViolations();
    await press("Save answer");
    await press("Reopen decision");
    fill(reason, "Consult the team.");
    await press("Confirm reopening");
    await expect(
      screen.findByRole("region", { name: "Your answer" }),
    ).resolves.toBeVisible();
    expect(fixture(changed)).toMatchObject({
      status: "proposed",
      customAnswer: null,
      answerNotes: null,
      answerChanges: [
        {
          reason: "Consult the team.",
          from: { customAnswer: "Use offsets throughout." },
          to: { status: "proposed" },
        },
        {
          reason: "Support legacy readers.",
          to: { customAnswer: "Use offsets throughout." },
        },
        { from: { optionLabel: "Opaque cursors" } },
      ],
    });
  });

  it("retains a stale draft and waits for an explicit second submission", async () => {
    await renderApp(`/decisions/${changed}`);
    await press("Change answer");
    fill(reason, "Use the latest proposal.");
    fill(custom, "Revised answer.");
    const current = fixture(changed);
    saveRecord({
      ...current,
      customAnswer: "Changed elsewhere.",
      version: current.version + 1,
    });
    await press("Save answer");
    await expect(
      within(screen.getByRole("region", { name: "Change answer" })).findByText(
        "This decision changed. Check the latest answer before saving again.",
      ),
    ).resolves.toBeVisible();
    expect(field(custom)).toHaveValue("Revised answer.");
    expect(field(reason)).toHaveValue("Use the latest proposal.");
    expect(fixture(changed).customAnswer).toBe("Changed elsewhere.");
    await press("Save answer");
    await waitFor(() => {
      expect(fixture(changed).customAnswer).toBe("Revised answer.");
    });
  });

  it("keeps a refused change and restores focus on cancellation", async () => {
    await renderApp(`/decisions/${changed}`);
    await press("Change answer");
    fill(reason, "Updated evidence.");
    failNext({
      method: "PUT",
      path: `/decisions/${changed}/answer`,
      status: 403,
    });
    await press("Save answer");
    await expect(
      within(screen.getByRole("region", { name: "Change answer" })).findByText(
        "You do not have permission to do that.",
      ),
    ).resolves.toBeVisible();
    expect(field(reason)).toHaveValue("Updated evidence.");
    await press("Cancel");
    expect(screen.getByRole("button", { name: "Change answer" })).toHaveFocus();
  });

  it("keeps a rejected decision rejected when revising its comment", async () => {
    const rejected = "D-00037-PLAT";
    await renderApp(`/decisions/${rejected}`);
    await press("Change answer");
    fill(reason, "Clarify the feedback.");
    fill("Comment (optional)", "Revisit next quarter.");
    await press("Save rejection");
    await waitFor(() => {
      expect(fixture(rejected)).toMatchObject({
        status: "rejected",
        answerNotes: "Revisit next quarter.",
        selectedOptionId: null,
      });
    });
  });

  it("keeps a viewer read-only", async () => {
    await renderApp(`/decisions/${changed}`, { persona: "viewer" });
    await screen.findByRole("region", { name: "Outcome" });
    expect(screen.queryByRole("button", { name: "Change answer" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Reopen decision" }),
    ).toBeNull();
  });

  it("never treats hidden approval choices as a plain decision", async () => {
    const detail = toDetail(fixture(approval));
    server.use(
      http.get(`*/api/v1/decisions/${approval}`, () =>
        HttpResponse.json({ ...detail, choices: null, hasChoices: true }),
      ),
    );
    await renderApp(`/decisions/${approval}`);
    const form = await screen.findByRole("region", { name: "Your answer" });
    expect(within(form).queryByRole("button")).toBeNull();
  });

  it("reopens an approval for new votes without a direct override", async () => {
    const { original, rule } = approvalFixture();
    saveRecord({
      ...original,
      status: "accepted",
      selectedOptionId: "approve-design",
      approvalProgress: {
        ...rule,
        mode: "all",
        approvers: [people.ada.id, people.rui.id],
        approvedBy: [people.ada.id, people.rui.id],
      },
    });
    await renderApp(`/decisions/${approval}`);
    await screen.findByRole("region", { name: "Outcome" });
    expect(screen.queryByRole("button", { name: "Change answer" })).toBeNull();
    await press("Reopen decision");
    fill(reason, "Review the layout again.");
    await press("Confirm reopening");
    await screen.findByRole("region", { name: "Your answer" });
    expect(screen.queryByRole("radio", { name: "Custom answer" })).toBeNull();
    expect(fixture(approval).approvalProgress?.approvedBy).toStrictEqual([]);
    await press("Answer");
    await waitFor(() => {
      expect(fixture(approval)).toMatchObject({
        status: "proposed",
        approvalProgress: {
          approvedBy: [people.ada.id],
          ruleVersion: rule.ruleVersion,
        },
      });
    });
    expect(screen.queryByRole("region", { name: "Outcome" })).toBeNull();
  });
});
