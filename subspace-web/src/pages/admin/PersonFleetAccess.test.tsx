import { act, screen, waitFor } from "@testing-library/react";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { exampleFleet } from "@/mocks/fixtures/fleets.ts";
import { people } from "@/mocks/fixtures/people.ts";
import { holdRefusal } from "@/test/held-refusal.ts";
import { stepRole } from "@/test/person-access.ts";
import {
  changeGrant,
  failReads,
  openFleetRole,
  recordGrants,
} from "@/test/person-fleets.ts";

const fromEveryone = "Observer from All members";
const grantPath = "*/api/v1/fleets/:fleetId/access/:subject";
const pairing = { name: "Allow pairing" };
const change = { name: "Change" };
const done = { name: "Done" };
const noOptions = { officerCode: false, pairing: false, providers: false };

describe("a fleet role chosen in a person's panel", () => {
  it("is not saved until it is confirmed, by key or by pointer", async () => {
    const write = recordGrants();
    const opened = await openFleetRole("Rui Barros");
    const { container, user, role, row, confirm } = opened;
    stepRole(role, "admiral");
    await user.selectOptions(role, "Observer");
    await expect(axe(container)).resolves.toHaveNoViolations();
    expect(
      row.getByText(
        "Change Rui Barros’s access to Example fleet from “Fleet administrator · OfficerCode · Pairing” to “Observer”? This takes away OfficerCode and pairing, and deletes existing pairings.",
      ),
    ).toBeVisible();
    expect(write).not.toHaveBeenCalled();
    await confirm();
    await expect(row.findByText("Saved as “Observer”.")).resolves.toBeVisible();
    expect(write).toHaveBeenCalledExactlyOnceWith(people.rui.id, {
      ...noOptions,
      version: 1,
      role: "observer",
    });
  });

  it("is asked once, with the permissions that go with it", async () => {
    const write = recordGrants();
    const opened = await openFleetRole("Noor Haddad");
    const { user, role, row, confirm } = opened;
    await user.selectOptions(role, "Admiral");
    await user.click(row.getByRole("checkbox", pairing));
    expect(
      row.getByText(
        `Change Noor Haddad’s access to Example fleet from “${fromEveryone}” to “Admiral · Pairing”?`,
      ),
    ).toBeVisible();
    await confirm();
    await row.findByText("Saved as “Admiral · Pairing”.");
    expect(write).toHaveBeenCalledExactlyOnceWith(people.noor.id, {
      ...noOptions,
      version: 1,
      role: "admiral",
      pairing: true,
    });
    await waitFor(() => {
      expect(role).toHaveFocus();
    });
  });

  it("asks before one permission is taken away, too", async () => {
    const write = recordGrants();
    const { user, row } = await openFleetRole("Rui Barros");
    const allowed = row.getByRole("checkbox", pairing);
    await user.click(allowed);
    expect(
      row.getByText(
        /to “Fleet administrator · OfficerCode”\? This takes away pairing, and deletes existing pairings\.$/u,
      ),
    ).toBeVisible();
    // Putting it back leaves nothing to ask.
    await user.click(allowed);
    expect(row.queryByRole("button")).toBeNull();
    expect(write).not.toHaveBeenCalled();
  });

  it("keeps its permissions as keys pass a role without them", async () => {
    const { role, row } = await openFleetRole("Rui Barros");
    stepRole(role, "admiral");
    stepRole(role, "observer");
    stepRole(role, "admiral");
    expect(
      row.getByText(/ to “Admiral · OfficerCode · Pairing”\?$/u),
    ).toBeVisible();
    stepRole(role, "fleetAdmin");
    expect(row.getByRole("checkbox", pairing)).toBeChecked();
    expect(row.queryByRole("button")).toBeNull();
  });

  it("goes back to the saved role on Cancel", async () => {
    const { user, role, row } = await openFleetRole("Noor Haddad");
    await user.selectOptions(role, "Admiral");
    await user.click(row.getByRole("checkbox", pairing));
    await user.click(row.getByRole("button", { name: "Cancel" }));
    expect(role).toHaveValue("");
    expect(role).toHaveFocus();
    expect(row.queryByRole("button")).toBeNull();
  });

  it("can take the grant away, down to what All members still give", async () => {
    const write = recordGrants();
    const { user, role, row, confirm } = await openFleetRole("Rui Barros");
    await user.selectOptions(role, fromEveryone);
    await confirm();
    await row.findByText(`Saved as “${fromEveryone}”.`);
    expect(write).toHaveBeenCalledExactlyOnceWith(people.rui.id, {
      ...noOptions,
      version: 1,
      role: null,
    });
    // What was said of this change goes with the next one.
    stepRole(role, "observer");
    expect(row.queryByText(/^Saved/u)).toBeNull();
  });

  it("is not said to be saved once someone else changed it", async () => {
    const opened = await openFleetRole("Rui Barros");
    const { user, services, role, row, confirm } = opened;
    await user.selectOptions(role, "Admiral");
    await confirm();
    await row.findByText(/^Saved as “Admiral/u);
    await changeGrant(people.rui.id, "observer", 2);
    await act(async () =>
      services.queryClient.invalidateQueries({ queryKey: ["fleets"] }),
    );
    await waitFor(() => {
      expect(role).toHaveValue("observer");
    });
    expect(row.queryByText(/^Saved/u)).toBeNull();
  });

  it("cannot be changed, sent again or dropped while it saves", async () => {
    const { started, release } = holdRefusal(grantPath, 403, "put");
    const { user, role, row, confirm } = await openFleetRole("Rui Barros");
    await user.selectOptions(role, "Admiral");
    await confirm();
    await started;
    expect(role).toBeDisabled();
    expect(row.getByRole("checkbox", pairing)).toBeDisabled();
    expect(row.getByRole("button", change)).toBeDisabled();
    expect(row.getByRole("button", { name: "Cancel" })).toBeDisabled();
    release();
    await waitFor(() => {
      expect(role).toBeEnabled();
    });
  });

  it("says where access comes from, and where to change that grant", async () => {
    const { drawer, role } = await openFleetRole("Noor Haddad");
    expect(role).toHaveDisplayValue(fromEveryone);
    await expect(
      drawer.findByRole("combobox", { name: "Training fleet" }),
    ).resolves.toHaveDisplayValue("No direct grant");
    expect(drawer.queryByRole("group", { name: /All members/u })).toBeNull();
    expect(drawer.getByRole("link", { name: "Fleet access" })).toHaveAttribute(
      "href",
      `/admin/fleet-access?subject=${people.noor.id}`,
    );
  });
});

describe("a fleet role that is not confirmed as the panel closes", () => {
  it("is asked about", async () => {
    const write = recordGrants();
    const { user, drawer, role, row } = await openFleetRole("Noor Haddad");
    await user.selectOptions(role, "Admiral");
    await user.click(drawer.getByRole("button", done));
    await user.click(drawer.getByRole("button", { name: "Keep editing" }));
    expect(row.getByRole("button", change)).toBeVisible();
    await user.keyboard("{Escape}");
    await user.click(drawer.getByRole("button", { name: "Discard" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(write).not.toHaveBeenCalled();
  });

  it("is dropped by Discard where leaving comes back to the open panel", async () => {
    const write = recordGrants();
    const { user, router, drawer, role } = await openFleetRole("Noor Haddad");
    const fleet = { name: "Example fleet" };
    await user.selectOptions(role, "Admiral");
    // The page's filter is part of its address, so this is the same page.
    act(() => {
      void router.navigate({ to: "/admin/people", search: { project: "x" } });
    });
    await user.click(await drawer.findByRole("button", { name: "Discard" }));
    await waitFor(() => {
      expect(drawer.getByRole("combobox", fleet)).toHaveValue("");
    });
    expect(drawer.queryByRole("button", change)).toBeNull();
    expect(write).not.toHaveBeenCalled();
  });

  it("is dropped when the fleet can no longer be read", async () => {
    const opened = await openFleetRole("Noor Haddad");
    const { user, services, drawer, role } = opened;
    await user.selectOptions(role, "Admiral");
    failReads(`/fleets/${exampleFleet.id}/access`, 403);
    await act(async () =>
      services.queryClient.invalidateQueries({ queryKey: ["fleets"] }),
    );
    await waitFor(() => {
      expect(role).not.toBeInTheDocument();
    });
    await user.click(drawer.getByRole("button", done));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  });
});
