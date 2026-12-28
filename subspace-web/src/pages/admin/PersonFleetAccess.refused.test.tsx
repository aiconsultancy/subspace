import { screen, waitFor } from "@testing-library/react";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { exampleFleet } from "@/mocks/fixtures/fleets.ts";
import { people } from "@/mocks/fixtures/people.ts";
import { failNext } from "@/mocks/state.ts";
import { holdRefusal } from "@/test/held-refusal.ts";
import { stepRole } from "@/test/person-access.ts";
import {
  changeFleetAccess,
  changeGrant,
  deactivateEveryone,
  failReads,
  openFleetRole,
  recordGrants,
} from "@/test/person-fleets.ts";

const grantPath = "*/api/v1/fleets/:fleetId/access/:subject";
const change = { name: "Change" };
const done = { name: "Done" };
const noOptions = { officerCode: false, pairing: false, providers: false };

describe("a fleet role that is refused", () => {
  it("asks again from the role someone else set, and is not sent by itself", async () => {
    const opened = await openFleetRole("Rui Barros");
    const { container, user, role, row, confirm } = opened;
    await changeGrant(people.rui.id, "admiral");
    const write = recordGrants();
    await user.selectOptions(role, "Observer");
    await confirm();
    await expect(row.findByRole("alert")).resolves.toHaveTextContent(
      "Someone else changed this fleet’s access",
    );
    await row.findByText(/ from “Admiral” to “Observer”\?$/u);
    await expect(axe(container)).resolves.toHaveNoViolations();
    expect(write).toHaveBeenCalledTimes(1);
    await confirm();
    await row.findByText("Saved as “Observer”.");
    expect(write).toHaveBeenLastCalledWith(
      people.rui.id,
      expect.objectContaining({ version: 2, role: "observer" }),
    );
  });

  it("waits for the fleet to be read again when that fails too", async () => {
    const { user, role, row, confirm } = await openFleetRole("Rui Barros");
    await changeGrant(people.rui.id, "admiral");
    const reads = failReads(`/fleets/${exampleFleet.id}/access`);
    await user.selectOptions(role, "Observer");
    await confirm();
    await row.findByText(/^Someone else changed this fleet’s access/u);
    await row.findByText(/^Showing what was last read/u);
    expect(role).toHaveValue("observer");
    expect(role).toBeDisabled();
    expect(row.getByRole("button", change)).toBeDisabled();
    reads.recover();
  });

  it("stays, with the reason, until the next choice", async () => {
    const opened = await openFleetRole("Rui Barros");
    const { user, role, row, confirm } = opened;
    failNext({ status: 500, path: "/access/", method: "PUT" });
    await user.selectOptions(role, "Observer");
    await confirm();
    await expect(row.findByRole("alert")).resolves.toHaveTextContent(
      "Something went wrong.",
    );
    expect(role).toHaveValue("observer");
    expect(row.getByRole("button", change)).toBeVisible();
    // The row says why, so nothing else does.
    expect(screen.queryByText(/was not changed\./u)).toBeNull();
    stepRole(role, "admiral");
    expect(row.queryByRole("alert")).toBeNull();
  });

  it("says when the fleet is gone", async () => {
    holdRefusal(grantPath, 404, "put").release();
    const { user, role, row, confirm } = await openFleetRole("Rui Barros");
    await user.selectOptions(role, "Observer");
    await confirm();
    await expect(row.findByRole("alert")).resolves.toHaveTextContent(
      /^This fleet isn’t available\./u,
    );
  });

  it("says when the person is no longer active", async () => {
    const { user, role, row, confirm } = await openFleetRole("Rui Barros");
    await deactivateEveryone();
    await user.selectOptions(role, "Observer");
    await confirm();
    await expect(row.findByRole("alert")).resolves.toHaveTextContent(
      /^Rui Barros is no longer active in the organisation\.$/u,
    );
    await waitFor(() => {
      expect(row.getByRole("button", change)).toBeDisabled();
    });
  });

  it("ends when it was saved after all", async () => {
    const { user, role, row, confirm } = await openFleetRole("Rui Barros");
    const { id: subject } = people.rui;
    await changeFleetAccess(exampleFleet.id, {
      version: 2,
      grants: [{ ...noOptions, subject, role: "observer" }],
    });
    failNext({ status: 0, path: "/access/", method: "PUT" });
    await user.selectOptions(role, "Observer");
    await confirm();
    await waitFor(() => {
      expect(row.queryByRole("button")).toBeNull();
    });
    expect(role).toHaveValue("observer");
    expect(row.queryByRole("alert")).toBeNull();
  });

  it("is told on the page when the reader stops managing the fleet", async () => {
    const opened = await openFleetRole("Rui Barros");
    const { user, drawer, role, confirm } = opened;
    await changeFleetAccess(exampleFleet.id, {
      canManage: false,
      grants: [],
      people: [],
    });
    const { release } = holdRefusal(grantPath, 403, "put");
    release();
    await user.selectOptions(role, "Observer");
    await confirm();
    await expect(
      screen.findByText(
        "Rui Barros’s access to Example fleet was not changed. Refused.",
      ),
    ).resolves.toBeInTheDocument();
    expect(role).not.toBeInTheDocument();
    // Nothing is left to ask about.
    await user.click(drawer.getByRole("button", done));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  });

  it("is told on the page once the panel is closed", async () => {
    const { started, release } = holdRefusal(grantPath, 403, "put");
    const opened = await openFleetRole("Rui Barros");
    const { user, drawer, role, confirm } = opened;
    await user.selectOptions(role, "Admiral");
    await confirm();
    await started;
    await user.click(drawer.getByRole("button", done));
    release();
    await expect(
      screen.findByText(
        "Rui Barros’s access to Example fleet was not changed. Refused.",
      ),
    ).resolves.toBeInTheDocument();
  });
});
