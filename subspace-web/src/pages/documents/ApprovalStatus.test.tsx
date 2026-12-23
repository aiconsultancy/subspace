import { screen } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

import type { RevisionApprovalStatus } from "@/integrations/documents/types.ts";

const path =
  "*/api/v1/documents/:reference/revisions/:number/human-approval-status";

async function show(changes: Partial<RevisionApprovalStatus>) {
  server.use(
    http.get(path, () =>
      HttpResponse.json({
        revision: 5,
        required: true,
        appliesToCurrentRevision: true,
        satisfiesCurrentRule: false,
        previousProject: false,
        status: "missing",
        decisionReference: null,
        missingScreenshot: false,
        mode: null,
        approvers: [],
        ...changes,
      } satisfies RevisionApprovalStatus),
    ),
  );
  await renderApp("/documents/PLAT-DOC-4");
}

describe("the current human approval rule", () => {
  it("makes a missing decision explicit", async () => {
    await show({ missingScreenshot: true });
    await expect(
      screen.findByText(/No decision has been proposed/u),
    ).resolves.toBeVisible();
    expect(screen.getByText("Any eligible person can approve.")).toBeVisible();
    expect(screen.getByText(/still needs a design screenshot/u)).toBeVisible();
  });

  it("distinguishes no rule from a missing decision", async () => {
    await show({
      required: false,
      appliesToCurrentRevision: false,
      satisfiesCurrentRule: null,
    });
    await expect(
      screen.findByText(/does not require human approval/u),
    ).resolves.toBeVisible();
  });

  it("does not apply the current rule to an old revision", async () => {
    await renderApp("/documents/PLAT-DOC-4?revision=3");
    await expect(
      screen.findByText(/only to the latest active revision/u),
    ).resolves.toBeVisible();
  });

  it("distinguishes a previous project approval from current requirements", async () => {
    await show({
      status: "approved",
      previousProject: true,
      mode: "all",
      approvers: [
        {
          userId: "one",
          displayName: "Maple",
          eligible: true,
          approved: false,
        },
        { userId: "two", displayName: null, eligible: false, approved: false },
      ],
    });
    await expect(screen.findByText(/previous project/u)).resolves.toBeVisible();
    expect(
      screen.getByText(/still required under the current project rules/u),
    ).toBeVisible();
    expect(
      screen.getByText("All must approve: Maple, Ineligible reviewer"),
    ).toBeVisible();
  });

  it("shows which eligible reviewer met an any rule", async () => {
    await show({
      status: "approved",
      satisfiesCurrentRule: true,
      mode: "any",
      approvers: [
        { userId: "one", displayName: "Maple", eligible: true, approved: true },
        { userId: "two", displayName: "Elm", eligible: true, approved: false },
      ],
    });
    await expect(
      screen.findByText("Human approval requirement met."),
    ).resolves.toBeVisible();
    expect(
      screen.getByText("Any one can approve: Maple (approved), Elm"),
    ).toBeVisible();
  });

  it("never shows a favourable result for a different revision", async () => {
    await show({ revision: 4, satisfiesCurrentRule: true });
    await expect(
      screen.findByText(/requirements are unavailable/u),
    ).resolves.toBeVisible();
  });

  it("keeps history when access to current policy is refused", async () => {
    server.use(http.get(path, () => new HttpResponse(null, { status: 403 })));
    await renderApp("/documents/PLAT-DOC-4");
    await expect(
      screen.findByText(/requirements are unavailable/u),
    ).resolves.toBeVisible();
    expect(
      screen.getByRole("region", {
        name: "Human approval history · revision 5",
      }),
    ).toBeVisible();
  });
});
