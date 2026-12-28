import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { initiativeIds, people } from "@/mocks/fixtures/people.ts";
import { failNext } from "@/mocks/state.ts";
import { holdRefusal } from "@/test/held-refusal.ts";
import {
  changeInitiativeRole,
  laterMessage,
  stepRole,
} from "@/test/person-access.ts";
import { renderApp } from "@/test/render.tsx";

const platform = `/admin/access?initiative=${initiativeIds.platform}`;
const membership = "*/api/v1/initiatives/:id/members/:userId";
const change = { name: "Change" };

async function members(initiative: string) {
  return within(
    await screen.findByRole("region", { name: `Members of ${initiative}` }),
  );
}

/** A role whose change was refused, with the reason in its row. */
async function refused(name: string, chosen: string) {
  const user = userEvent.setup();

  failNext({ status: 403, path: "/members/", method: "PUT" });

  const app = await renderApp(platform);
  const table = await members("Platform launch");
  const role = table.getByRole("combobox", { name: `Role for ${name}` });

  await user.selectOptions(role, chosen);
  await user.click(table.getByRole("button", change));
  await table.findByRole("alert");

  return { ...app, user, table, role };
}

describe("an initiative's members", () => {
  it("asks before saving a role, on the latest roster", async () => {
    const user = userEvent.setup();
    const { container } = await renderApp(platform);
    const table = await members("Platform launch");
    const noor = table.getByRole("combobox", { name: "Role for Noor Haddad" });
    stepRole(noor, "contributor");
    await expect(axe(container)).resolves.toHaveNoViolations();
    // A change made meanwhile leaves the question open, on a new version.
    const rui = within(table.getByRole("row", { name: /Rui Barros/u }));
    stepRole(rui.getByRole("combobox"), "viewer");
    await user.click(rui.getByRole("button", change));
    await screen.findByText("Rui Barros is now a viewer in Platform launch.");
    expect(
      table.getByText(
        "Change Noor Haddad’s role in Platform launch from “Viewer” to “Contributor”?",
      ),
    ).toBeVisible();
    await user.click(table.getByRole("button", change));
    await expect(
      screen.findByText("Noor Haddad is now a contributor in Platform launch."),
    ).resolves.toBeVisible();
    await waitFor(() => {
      expect(noor).toHaveFocus();
    });
  });

  it("does not ask the question of one initiative about another", async () => {
    const user = userEvent.setup();

    await renderApp(platform);
    await members("Platform launch");
    await user.click(screen.getByRole("button", { name: /^Mobile client/u }));

    const table = await members("Mobile client");

    stepRole(
      table.getByRole("combobox", { name: "Role for Rui Barros" }),
      "viewer",
    );
    await user.click(screen.getByRole("button", { name: /^Platform launch/u }));

    const other = await members("Platform launch");

    expect(
      other.getByRole("combobox", { name: "Role for Rui Barros" }),
    ).toHaveDisplayValue("Contributor");
    expect(other.queryByRole("button", change)).toBeNull();
  });

  it.each([
    [
      "another initiative",
      { to: "/admin/access", search: { initiative: initiativeIds.payments } },
    ],
    ["another page", { to: "/admin/people" }],
  ] as const)(
    "tells why a role was refused once %s is open",
    async (_place, target) => {
      const user = userEvent.setup();
      const { started, release } = holdRefusal(membership, 403, "put");
      const { router } = await renderApp(platform);
      const table = await members("Platform launch");
      const rui = within(table.getByRole("row", { name: /Rui Barros/u }));
      stepRole(rui.getByRole("combobox"), "viewer");
      await user.click(rui.getByRole("button", change));
      await started;
      await act(async () => router.navigate(target));
      release();
      await expect(
        screen.findByText(
          "Rui Barros’s role in Platform launch was not changed. Refused.",
        ),
      ).resolves.toBeInTheDocument();
    },
  );

  it("still tells why once the person was removed by someone else", async () => {
    const user = userEvent.setup();
    const { rui } = people;
    await renderApp(platform);
    const table = await members("Platform launch");
    const role = table.getByRole("combobox", { name: "Role for Rui Barros" });
    await changeInitiativeRole(initiativeIds.platform, rui.id, null);
    await user.selectOptions(role, "Viewer");
    await user.click(table.getByRole("button", change));
    await expect(
      screen.findByText(
        /^Rui Barros’s role in Platform launch was not changed\. Someone else changed/u,
      ),
    ).resolves.toBeInTheDocument();
    expect(role).not.toBeInTheDocument();
  });

  it("says nothing of an old refusal while the role is saved again", async () => {
    const { user, table, role } = await refused("Noor Haddad", "Contributor");
    const { started } = holdRefusal(membership, 403, "put");
    await user.click(table.getByRole("button", change));
    await started;
    await user.click(screen.getByRole("button", { name: /^Mobile client/u }));
    expect(role).not.toBeInTheDocument();
    await laterMessage();
    expect(screen.queryByText(/^Noor Haddad’s role/u)).toBeNull();
  });

  it("says nothing of an old refusal about a new choice", async () => {
    const { user, table, role } = await refused("Jonas Weber", "Contributor");
    await user.click(table.getByRole("button", { name: "Cancel" }));
    await user.selectOptions(role, "Contributor");
    await user.click(screen.getByRole("button", { name: /^Mobile client/u }));
    expect(role).not.toBeInTheDocument();
    await laterMessage();
    expect(screen.queryByText(/^Jonas Weber’s role/u)).toBeNull();
  });

  it("does not tell the next person why a role was refused", async () => {
    const opened = await refused("Jane Adeyemi", "Viewer");
    const { router, services, role } = opened;
    await act(async () => services.auth.signOut());
    await act(async () => router.navigate({ to: "/admin/people" }));
    expect(role).not.toBeInTheDocument();
    await laterMessage();
    expect(screen.queryByText(/^Jane Adeyemi’s role/u)).toBeNull();
  });

  it("leaves nothing to try when someone else chose the same role", async () => {
    const user = userEvent.setup();
    const { joe } = people;
    await renderApp(platform);
    const table = await members("Platform launch");
    const role = table.getByRole("combobox", { name: "Role for Joe Santos" });
    await changeInitiativeRole(initiativeIds.platform, joe.id, "viewer");
    await user.selectOptions(role, "Viewer");
    await user.click(table.getByRole("button", change));
    await waitFor(() => {
      expect(table.queryByRole("button", change)).toBeNull();
    });
    expect(role).toHaveValue("viewer");
    await user.click(screen.getByRole("button", { name: /^Mobile client/u }));
    expect(role).not.toBeInTheDocument();
    await laterMessage();
    expect(
      screen.queryByText(/^(?:Joe Santos’s role.*)?Someone else changed/u),
    ).toBeNull();
  });

  it("keeps the choice after a conflict, and saves it once confirmed again", async () => {
    const user = userEvent.setup();

    await renderApp(platform);

    const table = await members("Platform launch");
    const rui = table.getByRole("combobox", { name: "Role for Rui Barros" });
    const { noor } = people;

    await changeInitiativeRole(initiativeIds.platform, noor.id, "contributor");
    await user.selectOptions(rui, "Viewer");
    await user.click(table.getByRole("button", change));
    await expect(table.findByRole("alert")).resolves.toHaveTextContent(
      "Someone else changed this initiative’s access",
    );
    await waitFor(() => {
      expect(
        table.getByRole("combobox", { name: "Role for Noor Haddad" }),
      ).toHaveDisplayValue("Contributor");
    });
    expect(rui).toHaveDisplayValue("Viewer");
    await user.click(table.getByRole("button", change));
    await expect(
      screen.findByText("Rui Barros is now a viewer in Platform launch."),
    ).resolves.toBeVisible();
  });
});
