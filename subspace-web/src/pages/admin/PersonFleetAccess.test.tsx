import { fireEvent, screen, waitFor } from "@testing-library/react";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { exampleFleet } from "@/mocks/fixtures/fleets.ts";
import { people } from "@/mocks/fixtures/people.ts";
import { failNext } from "@/mocks/state.ts";
import { send } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import {
  changeFleetAccess,
  openFleetRole,
  recordGrants,
} from "@/test/person-fleets.ts";

const fromEveryone = "Observer from All members";
const pairing = { name: "Allow pairing" };
const noOptions = { officerCode: false, pairing: false, providers: false };

/** One step through a closed list with an arrow key, as a browser reports it. */
function step(role: HTMLElement, value: string) {
  fireEvent.keyDown(role, { key: "ArrowUp" });
  fireEvent.change(role, { target: { value } });
}

describe("fleet access in a person's panel", () => {
  it("saves a lower role at once, against the version read, with the panel's notice", async () => {
    const write = recordGrants();
    const { container, user, drawer, role } = await openFleetRole("Rui Barros");
    await expect(axe(container)).resolves.toHaveNoViolations();
    await user.selectOptions(role, "Admiral");
    await expect(
      drawer.findByText(
        "Rui Barros is now Admiral · OfficerCode · Pairing on Example fleet.",
      ),
    ).resolves.toBeVisible();
    expect(write.mock.calls).toStrictEqual([
      [
        people.rui.id,
        {
          version: 1,
          role: "admiral",
          officerCode: true,
          pairing: true,
          providers: false,
        },
      ],
    ]);
    await waitFor(() => {
      expect(role).toBeEnabled();
    });
  });

  it("asks before giving more, once for the whole change", async () => {
    const write = recordGrants();

    const { container, user, drawer, role, row } =
      await openFleetRole("Noor Haddad");

    await user.selectOptions(role, "Admiral");
    await user.click(row.getByRole("checkbox", pairing));
    await expect(axe(container)).resolves.toHaveNoViolations();
    expect(
      row.getByText(
        "Change Noor Haddad to Admiral · Pairing on Example fleet?",
      ),
    ).toBeVisible();
    expect(write).not.toHaveBeenCalled();
    await user.click(row.getByRole("button", { name: "Change" }));
    await expect(
      drawer.findByText(
        "Noor Haddad is now Admiral · Pairing on Example fleet.",
      ),
    ).resolves.toBeVisible();
    expect(write).toHaveBeenCalledExactlyOnceWith(people.noor.id, {
      ...noOptions,
      version: 1,
      role: "admiral",
      pairing: true,
    });
  });

  it("drops the change on Cancel, back on the role", async () => {
    const write = recordGrants();
    const { user, role, row } = await openFleetRole("Noor Haddad");
    await user.selectOptions(role, "Admiral");
    await user.click(row.getByRole("button", { name: "Cancel" }));
    expect(role).toHaveValue("");
    expect(role).toHaveFocus();
    expect(row.queryByRole("button")).toBeNull();
    expect(write).not.toHaveBeenCalled();
  });

  it("leaves focus on the control that was used once a confirmed change is saved", async () => {
    const { user, drawer, row } = await openFleetRole("Rui Barros");
    const providers = { name: "Allow provider management" };
    await user.click(row.getByRole("checkbox", providers));
    await user.click(row.getByRole("button", { name: "Change" }));
    await drawer.findByText(/^Rui Barros is now/u);
    await waitFor(() => {
      expect(row.getByRole("checkbox", providers)).toHaveFocus();
    });
  });

  it("asks before allowing another permission, and takes one away at once", async () => {
    const write = recordGrants();
    const { user, drawer, row } = await openFleetRole("Rui Barros");

    const providers = row.getByRole("checkbox", {
      name: "Allow provider management",
    });

    await user.click(providers);
    expect(row.getByRole("button", { name: "Change" })).toBeVisible();
    // Putting it back leaves nothing to ask.
    await user.click(providers);
    expect(row.queryByRole("button")).toBeNull();
    expect(write).not.toHaveBeenCalled();
    await user.click(row.getByRole("checkbox", pairing));
    await expect(
      drawer.findByText(
        "Rui Barros is now Fleet administrator · OfficerCode on Example fleet.",
      ),
    ).resolves.toBeVisible();
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("asks before removing a role, and says what All members still give", async () => {
    const write = recordGrants();
    const { user, drawer, role, row } = await openFleetRole("Rui Barros");
    await user.selectOptions(role, fromEveryone);
    expect(
      row.getByText(
        `Remove Rui Barros’s role on Example fleet? ${fromEveryone} stays.`,
      ),
    ).toBeVisible();
    expect(write).not.toHaveBeenCalled();
    await user.click(row.getByRole("button", { name: "Remove" }));
    await expect(
      drawer.findByText(`Rui Barros is now ${fromEveryone} on Example fleet.`),
    ).resolves.toBeVisible();
    expect(write).toHaveBeenCalledExactlyOnceWith(people.rui.id, {
      ...noOptions,
      version: 1,
      role: null,
    });
  });

  it("writes nothing while the arrow keys pass through the roles", async () => {
    const write = recordGrants();
    const { user, drawer, role, row } = await openFleetRole("Rui Barros");
    step(role, "admiral");
    // A click does not save the role that a key only passed through.
    await user.click(row.getByRole("checkbox", pairing));
    step(role, "observer");
    expect(role).toBeEnabled();
    expect(
      row.getByText("Change Rui Barros to Observer on Example fleet?"),
    ).toBeVisible();
    expect(write).not.toHaveBeenCalled();
    await user.click(row.getByRole("button", { name: "Change" }));
    await drawer.findByText("Rui Barros is now Observer on Example fleet.");
    expect(write).toHaveBeenCalledExactlyOnceWith(people.rui.id, {
      ...noOptions,
      version: 1,
      role: "observer",
    });
  });

  it("shows access that comes only from All members, and where to change that grant", async () => {
    const { drawer, role } = await openFleetRole("Noor Haddad");
    expect(role).toHaveDisplayValue(fromEveryone);
    await expect(
      drawer.findByRole("combobox", { name: "Training fleet" }),
    ).resolves.toHaveDisplayValue("No access");
    expect(drawer.queryByRole("group", { name: /All members/u })).toBeNull();
    expect(drawer.getByRole("link", { name: "Fleet access" })).toHaveAttribute(
      "href",
      `/admin/fleet-access?subject=${people.noor.id}`,
    );
  });

  it("shows a conflict beside the role as it is now", async () => {
    const { container, user, drawer, role, row } =
      await openFleetRole("Rui Barros");

    await send("PUT", `/fleets/${exampleFleet.id}/access/${people.rui.id}`, {
      ...noOptions,
      version: 1,
      role: "admiral",
    });
    await user.click(row.getByRole("checkbox", pairing));
    await expect(drawer.findByRole("alert")).resolves.toHaveTextContent(
      "Someone else changed this fleet’s access",
    );
    expect(role).toHaveValue("admiral");
    expect(row.getByRole("checkbox", pairing)).not.toBeChecked();
    expect(drawer.queryByRole("status")).toBeNull();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("confirms against the version read when the change was made, and saves the next on the new one", async () => {
    const write = recordGrants();

    const { user, services, drawer, role, row } =
      await openFleetRole("Rui Barros");

    await user.click(
      row.getByRole("checkbox", { name: "Allow provider management" }),
    );
    // Someone else's change arrives while the question waits.
    await send("PUT", `/fleets/${exampleFleet.id}/access/${people.jonas.id}`, {
      ...noOptions,
      version: 1,
      role: "observer",
    });
    await services.queryClient.invalidateQueries({ queryKey: ["fleets"] });
    write.mockClear();
    await user.click(row.getByRole("button", { name: "Change" }));
    await drawer.findByText(/^Someone else changed this fleet’s access/u);
    await user.selectOptions(role, "Observer");
    await drawer.findByText("Rui Barros is now Observer on Example fleet.");
    expect(write.mock.calls).toStrictEqual([
      [people.rui.id, expect.objectContaining({ version: 1 })],
      [people.rui.id, expect.objectContaining({ version: 2 })],
    ]);
  });

  it("shows why a save was refused beside the role that is saved", async () => {
    const { user, drawer, role, row } = await openFleetRole("Rui Barros");
    failNext({ status: 500, path: "/access/", method: "PUT" });
    await user.selectOptions(role, "Observer");
    await expect(drawer.findByRole("alert")).resolves.toHaveTextContent(
      "Something went wrong.",
    );
    expect(role).toHaveValue("fleetAdmin");
    expect(row.getByRole("checkbox", pairing)).toBeChecked();
    expect(drawer.queryByRole("status")).toBeNull();
    // The next choice takes the message away.
    step(role, "admiral");
    expect(drawer.queryByRole("alert")).toBeNull();
  });

  it("reads the fleet again after a save without an answer", async () => {
    const { user, drawer, role } = await openFleetRole("Rui Barros");
    const { id: subject } = people.rui;
    await changeFleetAccess(exampleFleet.id, {
      version: 2,
      grants: [{ ...noOptions, subject, role: "observer" }],
    });
    failNext({ status: 0, path: "/access/", method: "PUT" });
    await user.selectOptions(role, "Observer");
    await expect(drawer.findByRole("alert")).resolves.toHaveTextContent(
      "could not reach the server",
    );
    await waitFor(() => {
      expect(role).toHaveValue("observer");
    });
  });

  it("says why nothing was saved when the reader stops managing the fleet", async () => {
    const { user, drawer, role } = await openFleetRole("Rui Barros");
    await changeFleetAccess(exampleFleet.id, {
      canManage: false,
      grants: [],
      people: [],
    });
    const detail = "Fleet access management requires an administrator.";
    server.use(
      http.put("*/api/v1/fleets/:fleetId/access/:subject", () =>
        HttpResponse.json({ detail }, { status: 403 }),
      ),
    );
    await user.selectOptions(role, "Observer");
    await expect(drawer.findByRole("alert")).resolves.toHaveTextContent(detail);
    expect(drawer.getByText("Example fleet")).toBeVisible();
    expect(role).not.toBeInTheDocument();
  });

  it("asks before the panel closes on a change that is not confirmed", async () => {
    const write = recordGrants();
    const { user, drawer, role, row } = await openFleetRole("Noor Haddad");
    await user.selectOptions(role, "Admiral");
    await user.click(drawer.getByRole("button", { name: "Done" }));
    await user.click(drawer.getByRole("button", { name: "Keep editing" }));
    expect(row.getByRole("button", { name: "Change" })).toBeVisible();
    await user.keyboard("{Escape}");
    await user.click(drawer.getByRole("button", { name: "Discard" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    // Nothing is left to ask about on the way to another page.
    await user.click(screen.getByRole("link", { name: "Fleets" }));
    await screen.findByRole("heading", { name: "Fleet grants" });
    expect(write).not.toHaveBeenCalled();
  });
});
