import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { exampleFleet, trainingFleet } from "@/mocks/fixtures/fleets.ts";
import { people } from "@/mocks/fixtures/people.ts";
import { call, send } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

const pagePath = "/admin/fleet-access";

const addName = { name: "Give access to" };

/** Opens the row of someone who has a grant. */
async function openRow(name: string) {
  const user = userEvent.setup();
  await user.click(
    await screen.findByRole("button", { name: `Change the grant for ${name}` }),
  );

  return user;
}

/** Opens a new row for someone who has none. */
async function addPerson(id: string) {
  const user = userEvent.setup();
  await user.selectOptions(await screen.findByRole("combobox", addName), id);
  await user.click(screen.getByRole("button", { name: "Add" }));

  return user;
}

/** The text of the rows, without the headings. */
function grantRows() {
  return within(screen.getByRole("region", { name: "Current fleet grants" }))
    .getAllByRole("row")
    .slice(1)
    .map((row) => row.textContent)
    .join("\n");
}

/** Holds the next write until the returned function runs. */
function holdSave() {
  const { promise, resolve } = Promise.withResolvers<void>();
  server.use(
    http.put(
      "*/api/v1/fleets/:fleetId/access/:subject",
      async () => {
        await promise;
      },
      { once: true },
    ),
  );

  return resolve;
}

describe("Fleet access", () => {
  it("opens from People and limits All members to Observer", async () => {
    const user = userEvent.setup();
    const { container } = await renderApp("/admin/people");
    const tabs = await screen.findByRole("navigation", { name: "Admin" });
    await user.click(within(tabs).getByRole("link", { name: "Fleets" }));

    await openRow("All members");
    const role = await screen.findByRole("combobox", { name: "Role" });
    expect(
      within(role).getByRole("option", { name: "Observer" }),
    ).toBeVisible();
    expect(within(role).queryByRole("option", { name: "Admiral" })).toBeNull();
    expect(
      screen.queryByRole("checkbox", { name: "Allow pairing" }),
    ).toBeNull();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("lists the grants by name and offers only the others to add", async () => {
    await renderApp(pagePath);
    const add = await screen.findByRole("combobox", addName);
    expect(grantRows()).toContain("All membersObserverChange");
    expect(grantRows()).toContain(
      "Rui BarrosFleet administrator · OfficerCode · PairingChange",
    );

    const options = within(add)
      .getAllByRole("option")
      .map((option) => option.textContent);

    expect(options).toContain("Noor Haddad");
    expect(options).not.toContain("Rui Barros");
    expect(options).not.toContain("All members");
  });

  it("opens from a person's access drawer with a row open for that person", async () => {
    const user = userEvent.setup();
    await renderApp("/admin/people");
    await user.click(
      await screen.findByRole("button", {
        name: "Change access for Jonas Weber",
      }),
    );
    const drawer = await screen.findByRole("dialog", { name: /Jonas Weber/u });
    await user.click(
      within(drawer).getByRole("link", { name: "Fleet access" }),
    );

    const row = await screen.findByRole("region", {
      name: "Grant for Jonas Weber",
    });

    expect(within(row).getByRole("combobox", { name: "Role" })).toHaveValue("");
  });

  it.each([
    ["all", "Someone without a grant"],
    ["missing", "Person unavailable. Choose someone."],
  ])("opens no row from a link to %s", async (subject, text) => {
    await renderApp(`${pagePath}?subject=${subject}`);
    await expect(
      screen.findByRole("combobox", addName),
    ).resolves.toHaveDisplayValue(text);
    expect(screen.queryByRole("button", { name: "Save grant" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Remove/u })).toBeNull();
  });

  it("keeps a former member's label when another grant goes, and confirms that theirs is revoked", async () => {
    const former = {
      role: "observer",
      pairing: false,
      providers: false,
      officerCode: false,
    };

    let subjects = [people.rui.id, people.jonas.id];

    const access = () =>
      HttpResponse.json({
        ...former,
        version: 3 - subjects.length,
        canManage: true,
        services: exampleFleet.services,
        grants: subjects.map((subject) => ({ ...former, subject })),
        people: [],
      });

    server.use(
      http.get("*/api/v1/fleets/:fleetId/access", access),
      http.put("*/api/v1/fleets/:fleetId/access/:subject", () => {
        subjects = [];

        return access();
      }),
    );
    await renderApp(pagePath);
    const user = await openRow("Former member 2");
    expect(screen.queryByText(new RegExp(people.jonas.id, "u"))).toBeNull();
    subjects = [people.jonas.id];
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => {
      expect(grantRows()).not.toContain("Former member 1");
    });
    await user.click(
      screen.getByRole("button", {
        name: "Remove the grant for Former member 2",
      }),
    );
    await user.click(screen.getByRole("button", { name: /^Remove$/u }));
    await expect(screen.findByText("Grant revoked.")).resolves.toBeVisible();
    expect(
      screen.queryByRole("option", { name: /^Former member/u }),
    ).toBeNull();
  });

  it("grants a human optional capabilities and revokes their direct role", async () => {
    await renderApp(pagePath);
    const user = await addPerson(people.noor.id);
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Role" }),
      "admiral",
    );
    await user.click(screen.getByRole("checkbox", { name: "Allow pairing" }));
    await user.click(screen.getByRole("button", { name: "Save grant" }));
    await expect(screen.findByText("Grant saved.")).resolves.toBeVisible();
    const close = { name: "Close the editor for Noor Haddad" };
    await user.click(screen.getByRole("button", close));
    expect(grantRows()).toContain("Noor HaddadAdmiral · PairingChange");
    await openRow("Noor Haddad");
    await user.click(
      screen.getByRole("button", { name: "Remove the grant for Noor Haddad" }),
    );
    await user.click(screen.getByRole("button", { name: /^Remove$/u }));
    await expect(screen.findByText("Grant revoked.")).resolves.toBeVisible();
    expect(screen.getByText(/also receives Observer access/u)).toBeVisible();
    await user.click(screen.getByRole("button", close));
    expect(grantRows()).not.toContain("Noor Haddad");
  });

  it("grants OfficerCode independently and clears the choice on downgrade", async () => {
    await renderApp(pagePath);
    const user = await addPerson(people.noor.id);
    const role = screen.getByRole("combobox", { name: "Role" });
    await user.selectOptions(role, "admiral");
    const option = { name: "Allow OfficerCode" };
    const code = screen.getByRole("checkbox", option);
    expect(code).not.toBeChecked();
    await user.click(code);
    await user.click(screen.getByRole("button", { name: "Save grant" }));
    await expect(screen.findByText("Grant saved.")).resolves.toBeVisible();
    expect(
      screen.getByRole("checkbox", { name: "Allow pairing" }),
    ).not.toBeChecked();
    await user.selectOptions(role, "observer");

    await user.selectOptions(role, "admiral");
    expect(screen.getByRole("checkbox", option)).not.toBeChecked();
  });

  it("keeps a conflicting draft and lets the administrator apply it to the refreshed roster", async () => {
    await renderApp(pagePath);
    const user = await addPerson(people.noor.id);
    const role = screen.getByRole("combobox", { name: "Role" });
    await user.selectOptions(role, "admiral");
    await user.click(
      screen.getByRole("checkbox", { name: "Allow provider management" }),
    );

    const otherWrite = await send(
      "PUT",
      `/fleets/${exampleFleet.id}/access/${people.jonas.id}`,
      {
        version: 1,
        role: "observer",
        pairing: false,
        providers: false,
      },
    );

    expect(otherWrite.status).toBe(200);
    const save = screen.getByRole("button", { name: "Save grant" });
    await user.click(save);
    const keep = await screen.findByRole("button", { name: "Keep draft" });
    expect(save).toBeDisabled();
    expect(role).toHaveValue("admiral");
    await user.click(keep);
    expect(save).toBeEnabled();
    await user.click(save);
    await expect(screen.findByText("Grant saved.")).resolves.toBeVisible();
  });

  it("requires a fresh removal after the grant changes", async () => {
    await renderApp(pagePath);
    const user = await openRow("Rui Barros");
    await send("PUT", `/fleets/${exampleFleet.id}/access/${people.rui.id}`, {
      version: 1,
      role: "admiral",
      officerCode: false,
      pairing: false,
      providers: false,
    });
    const remove = /Remove the grant for Rui/u;
    await user.click(screen.getByRole("button", { name: remove }));
    await user.click(screen.getByRole("button", { name: /^Remove$/u }));

    const discard = await screen.findByRole("button", {
      name: "Discard draft",
    });

    expect(screen.queryByRole("button", { name: "Keep draft" })).toBeNull();
    await user.click(discard);
    expect(screen.getByRole("combobox", { name: "Role" })).toHaveValue(
      "admiral",
    );
    expect(screen.getByRole("button", { name: remove })).toBeEnabled();
  });

  it("shows another administrator's grant beside the draft and discards without writing", async () => {
    await renderApp(pagePath);
    const user = await openRow("Rui Barros");
    const pairing = screen.getByRole("checkbox", { name: "Allow pairing" });
    await user.click(pairing);
    await send("PUT", `/fleets/${exampleFleet.id}/access/${people.rui.id}`, {
      version: 1,
      role: "fleetAdmin",
      officerCode: false,
      pairing: true,
      providers: false,
    });
    const save = screen.getByRole("button", { name: "Save grant" });
    await user.click(save);
    await expect(screen.findByText("Current grant")).resolves.toBeVisible();
    expect(screen.getByText("Your draft")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Discard draft" }));
    expect(pairing).toBeChecked();
    expect(
      screen.getByRole("checkbox", { name: "Allow OfficerCode" }),
    ).not.toBeChecked();
    expect(save).toBeDisabled();
  });

  it("cannot retain a personal draft that restores a lost permission", async () => {
    await renderApp(pagePath, { persona: "contributor" });
    const user = await openRow("Rui Barros");
    await user.click(screen.getByRole("checkbox", { name: "Allow pairing" }));
    await send("PUT", `/fleets/${exampleFleet.id}/access/${people.rui.id}`, {
      version: 1,
      role: "fleetAdmin",
      officerCode: false,
      pairing: true,
      providers: false,
    });
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    await expect(
      screen.findByRole("button", { name: "Keep draft" }),
    ).resolves.toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Discard draft" }));
    expect(
      screen.getByRole("checkbox", { name: "Allow OfficerCode" }),
    ).toBeDisabled();
  });

  it("lets a fleet administrator drop OfficerCode without a way to restore it themselves", async () => {
    await renderApp(pagePath, { persona: "contributor" });
    const user = await openRow("Rui Barros");
    const option = { name: "Allow OfficerCode" };
    await user.click(screen.getByRole("checkbox", option));
    await user.click(screen.getByRole("button", { name: "Save grant" }));
    await expect(screen.findByText("Grant saved.")).resolves.toBeVisible();
    expect(screen.getByRole("checkbox", option)).toBeDisabled();
    expect(screen.getByText("OfficerCode · No grant")).toBeVisible();
    expect(
      screen.getByRole("checkbox", { name: "Allow pairing" }),
    ).toBeChecked();
  });

  it("changes a grant in its row from the keyboard, with focus following", async () => {
    const { container } = await renderApp(pagePath);
    const user = await openRow("Rui Barros");
    const row = screen.getByRole("region", { name: "Grant for Rui Barros" });
    expect(row).toHaveFocus();
    await user.tab();
    await user.tab();
    await user.tab();
    await user.keyboard(" ");
    await expect(axe(container)).resolves.toHaveNoViolations();
    await user.tab();
    await user.tab();
    await user.keyboard("{Enter}");
    await expect(screen.findByText("Grant saved.")).resolves.toBeVisible();
    await waitFor(() => {
      expect(row).toHaveFocus();
    });
    const button = screen.getByRole("button", { name: /^Close the editor/u });
    button.focus();
    await user.keyboard("{Enter}");
    expect(grantRows()).toContain(
      "Rui BarrosFleet administrator · OfficerCodeChange",
    );
    expect(button).toHaveFocus();
  });

  it("keeps a draft through a refresh and asks before another row, or another page, drops it", async () => {
    const { router } = await renderApp(pagePath);
    const user = await openRow("Rui Barros");
    const pairing = screen.getByRole("checkbox", { name: "Allow pairing" });
    await user.click(pairing);
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => {
      expect(pairing).toBeEnabled();
    });
    expect(pairing).not.toBeChecked();

    const other = screen.getByRole("button", {
      name: "Change the grant for All members",
    });

    await user.click(other);
    await user.click(
      await screen.findByRole("button", { name: "Keep editing" }),
    );
    await waitFor(() => {
      expect(other).toHaveFocus();
    });
    expect(pairing).not.toBeChecked();

    await user.click(other);
    await user.click(await screen.findByRole("button", { name: "Discard" }));
    await waitFor(() => {
      expect(
        screen.getByRole("region", { name: "Grant for All members" }),
      ).toHaveFocus();
    });

    // Without a draft nothing asks, and a second draft asks again.
    await openRow("Rui Barros");
    const again = screen.getByRole("checkbox", { name: "Allow pairing" });
    expect(again).toBeChecked();
    await user.click(again);
    await user.click(screen.getByRole("link", { name: "People" }));
    await screen.findByRole("alertdialog", {
      name: "Discard your changes for Rui Barros?",
    });
    expect(router.state.location.pathname).toBe(pagePath);
    await user.click(screen.getByRole("button", { name: "Discard" }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/admin/people");
    });
  });

  it("forgets a discarded draft when the link leads back to the same fleet", async () => {
    await renderApp(pagePath, { persona: "contributor" });
    const user = await openRow("Rui Barros");
    const pairing = screen.getByRole("checkbox", { name: "Allow pairing" });
    await user.click(pairing);
    await user.click(screen.getByRole("link", { name: "Admin" }));
    await user.click(await screen.findByRole("button", { name: "Discard" }));
    await waitFor(() => {
      expect(pairing).toBeChecked();
    });
    expect(screen.getByRole("button", { name: "Save grant" })).toBeDisabled();
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("still asks when a refresh takes the person away", async () => {
    await renderApp(pagePath);
    const user = await addPerson(people.noor.id);
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Role" }),
      "observer",
    );

    const path = `/fleets/${exampleFleet.id}/access`;

    const { body: access } = await call<{ people: { id: string }[] }>(path);

    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    server.use(
      http.get(`*/api/v1${path}`, async () => {
        await held;

        return HttpResponse.json({
          ...access,
          people: access.people.filter(({ id }) => id !== people.noor.id),
        });
      }),
    );
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    await openRow("Rui Barros");
    await screen.findByRole("alertdialog", {
      name: "Discard your changes for Noor Haddad?",
    });
    release();
    await screen.findByRole("alertdialog", { name: "Discard your changes?" });
    await user.click(screen.getByRole("button", { name: "Discard" }));
    await expect(
      screen.findByRole("region", { name: "Grant for Rui Barros" }),
    ).resolves.toBeVisible();
  });

  it("asks before another fleet, which opens without the row", async () => {
    await renderApp(`${pagePath}?fleet=${trainingFleet.id}`);
    const fleet = await screen.findByRole("combobox", { name: "Fleet" });
    await screen.findByText("This fleet has no grants.");
    const user = userEvent.setup();
    await user.selectOptions(fleet, exampleFleet.id);
    await openRow("Rui Barros");
    await user.click(screen.getByRole("checkbox", { name: "Allow pairing" }));
    await user.selectOptions(fleet, trainingFleet.id);
    await user.click(await screen.findByRole("button", { name: "Discard" }));
    await waitFor(() => {
      expect(fleet).toHaveValue(trainingFleet.id);
    });
    expect(grantRows()).toBe("This fleet has no grants.");
  });

  it("asks nothing about a change that was put back", async () => {
    await renderApp(pagePath);
    const user = await openRow("Rui Barros");
    const pairing = screen.getByRole("checkbox", { name: "Allow pairing" });
    const save = screen.getByRole("button", { name: "Save grant" });
    await user.click(pairing);
    expect(save).toBeEnabled();
    await user.click(pairing);
    expect(save).toBeDisabled();
    await openRow("All members");
    expect(
      screen.getByRole("region", { name: "Grant for All members" }),
    ).toHaveFocus();
  });

  it("keeps to one row while its grant is saved, and its notice with it", async () => {
    const release = holdSave();
    await renderApp(pagePath);
    const user = await openRow("Rui Barros");
    await user.selectOptions(
      screen.getByRole("combobox", addName),
      people.noor.id,
    );
    await user.click(screen.getByRole("checkbox", { name: "Allow pairing" }));
    await user.click(screen.getByRole("button", { name: "Save grant" }));

    const locked = [
      screen.getByRole("button", { name: "Change the grant for All members" }),
      screen.getByRole("button", { name: "Close the editor for Rui Barros" }),
      screen.getByRole("combobox", addName),
      screen.getByRole("button", { name: "Add" }),
    ];

    for (const control of locked) expect(control).toBeDisabled();

    release();
    await screen.findByText("Grant saved.");

    for (const control of locked) expect(control).toBeEnabled();

    await openRow("All members");
    expect(screen.queryByText("Grant saved.")).toBeNull();
  });

  it("does not offer to discard a grant that is being saved", async () => {
    const release = holdSave();
    const { router } = await renderApp(pagePath);
    const user = await openRow("Rui Barros");
    await user.click(screen.getByRole("checkbox", { name: "Allow pairing" }));
    await user.click(screen.getByRole("button", { name: "Save grant" }));
    await user.click(screen.getByRole("link", { name: "People" }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/admin/people");
    });
    release();
  });

  it("closes a row added for someone without giving them anything", async () => {
    await renderApp(`${pagePath}?fleet=${trainingFleet.id}`);
    const user = await addPerson(people.noor.id);
    expect(
      screen.getByRole("region", { name: "Grant for Noor Haddad" }),
    ).toHaveFocus();
    expect(screen.getByRole("button", { name: "Save grant" })).toBeDisabled();
    await user.click(
      screen.getByRole("button", { name: "Close the editor for Noor Haddad" }),
    );
    expect(grantRows()).toBe("This fleet has no grants.");
    expect(
      screen.getByRole("region", { name: "Current fleet grants" }),
    ).toHaveFocus();
  });

  it("keeps a fleet administrator's controls scoped to their fleet", async () => {
    const user = userEvent.setup();
    await renderApp(pagePath, { persona: "contributor" });
    await expect(
      screen.findByRole("heading", { name: "Fleet grants" }),
    ).resolves.toBeVisible();
    const fleet = screen.getByRole("combobox", { name: "Fleet" });
    await user.selectOptions(fleet, trainingFleet.id);
    await expect(screen.findByText("No fleet access")).resolves.toBeVisible();
    expect(screen.getByText("Configured services: none")).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Fleet grants" })).toBeNull();
    expect(screen.queryByRole("link", { name: "People" })).toBeNull();
  });

  it("shows an observer their effective access without grant management", async () => {
    await renderApp(pagePath, { persona: "viewer" });

    const summary = await screen.findByRole("region", {
      name: "Your effective access",
    });

    expect(within(summary).getByText("Observer")).toBeVisible();
    expect(within(summary).getByText("OfficerCode · No grant")).toBeVisible();
    expect(
      screen.getByText(
        "Configured services: Stargate · AgentsView · OfficerCode · Pairing",
      ),
    ).toBeVisible();
    expect(screen.queryByRole("combobox", addName)).toBeNull();
    expect(screen.queryByRole("button", { name: /^Change/u })).toBeNull();
  });

  it.each([403, 404] as const)(
    "takes the grants away when a refresh is refused with %i",
    async (status) => {
      const grants = { name: "Fleet grants" };
      await renderApp(pagePath);
      await screen.findByRole("heading", grants);
      server.use(
        http.get(`*/api/v1/fleets/${exampleFleet.id}/access`, () =>
          HttpResponse.json({}, { status }),
        ),
      );
      await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
      await expect(screen.findByRole("alert")).resolves.toBeVisible();
      expect(screen.queryByRole("heading", grants)).toBeNull();
      expect(
        screen.queryByRole("region", { name: "Your effective access" }),
      ).toBeNull();
    },
  );

  it("keeps the initial fleet on reorder and hides grants on removal until another is selected", async () => {
    const user = userEvent.setup();
    await renderApp(pagePath);
    await screen.findByRole("heading", { name: "Fleet grants" });
    const fleet = screen.getByRole("combobox", { name: "Fleet" });
    const refresh = screen.getByRole("button", { name: "Refresh" });
    let items = [trainingFleet, exampleFleet];
    server.use(http.get("*/api/v1/fleets", () => HttpResponse.json({ items })));
    await user.click(refresh);
    await waitFor(() => {
      expect(within(fleet).getAllByRole("option")[0]).toHaveTextContent(
        "Training fleet",
      );
    });
    expect(fleet).toHaveValue(exampleFleet.id);
    items = [trainingFleet];
    await waitFor(() => {
      expect(refresh).toBeEnabled();
    });
    await user.click(refresh);
    await screen.findByRole("option", { name: /Fleet unavailable/u });
    expect(fleet).toHaveValue("");
    expect(screen.queryByRole("heading", { name: "Fleet grants" })).toBeNull();
    await user.selectOptions(fleet, trainingFleet.id);
    await screen.findByRole("heading", { name: "Fleet grants" });
  });
});
