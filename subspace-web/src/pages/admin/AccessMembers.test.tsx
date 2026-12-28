import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { initiativeIds, people } from "@/mocks/fixtures/people.ts";
import { holdRefusal } from "@/test/held-refusal.ts";
import { changeInitiativeRole, stepRole } from "@/test/person-access.ts";
import { renderApp } from "@/test/render.tsx";

const platform = `/admin/access?initiative=${initiativeIds.platform}`;
const change = { name: "Change" };

async function members(initiative: string) {
  return within(
    await screen.findByRole("region", { name: `Members of ${initiative}` }),
  );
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
      const path = "*/api/v1/initiatives/:id/members/:userId";
      const { started, release } = holdRefusal(path, 403, "put");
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

  it("leaves nothing to try when someone else chose the same role", async () => {
    const user = userEvent.setup();
    const { rui } = people;
    await renderApp(platform);
    const table = await members("Platform launch");
    const role = table.getByRole("combobox", { name: "Role for Rui Barros" });
    await changeInitiativeRole(initiativeIds.platform, rui.id, "viewer");
    await user.selectOptions(role, "Viewer");
    await user.click(table.getByRole("button", change));
    await waitFor(() => {
      expect(table.queryByRole("button", change)).toBeNull();
    });
    expect(role).toHaveValue("viewer");
    expect(screen.queryByText(/try again/u)).toBeNull();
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
