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

/** Where someone goes from an initiative. */
const elsewhere = [
  [
    "another initiative",
    { to: "/admin/access", search: { initiative: initiativeIds.payments } },
  ],
  ["another page", { to: "/admin/people" }],
] as const;

type App = Awaited<ReturnType<typeof renderApp>>;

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

/** What the refusal of Rui's role says on the page, when its row can't. */
const told = /^Rui Barros’s role .* You do not have permission/u;

/** Someone else removes a person, which the page then reads. */
async function removeElsewhere({ services }: App, userId: string) {
  await changeInitiativeRole(initiativeIds.platform, userId, null);
  await act(async () => services.queryClient.invalidateQueries());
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
    await user.click(
      within(screen.getByRole("main")).getByRole("button", {
        name: /^Mobile client/u,
      }),
    );

    const table = await members("Mobile client");

    stepRole(
      table.getByRole("combobox", { name: "Role for Rui Barros" }),
      "viewer",
    );
    await user.click(
      within(screen.getByRole("main")).getByRole("button", {
        name: /^Platform launch/u,
      }),
    );

    const other = await members("Platform launch");

    expect(
      other.getByRole("combobox", { name: "Role for Rui Barros" }),
    ).toHaveDisplayValue("Contributor");
    expect(other.queryByRole("button", change)).toBeNull();
  });

  it.each(elsewhere)(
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

  it("tells why when someone else removed the person while it saved", async () => {
    const user = userEvent.setup();
    const { started, release } = holdRefusal(membership, 403, "put");
    const app = await renderApp(platform);
    const table = await members("Platform launch");
    const role = table.getByRole("combobox", { name: "Role for Rui Barros" });
    await user.selectOptions(role, "Viewer");
    await user.click(table.getByRole("button", change));
    await started;
    await removeElsewhere(app, people.rui.id);
    await waitFor(() => {
      expect(role).not.toBeInTheDocument();
    });
    release();
    await expect(
      screen.findByText(
        "Rui Barros’s role in Platform launch was not changed. Refused.",
      ),
    ).resolves.toBeInTheDocument();
  });

  it("does not tell it again to whoever removes the person here", async () => {
    const { user, role } = await refused("Rui Barros", "Viewer");
    await user.click(screen.getByRole("button", { name: "Remove Rui Barros" }));
    await user.click(screen.getByRole("button", { name: "Remove" }));
    await screen.findByText(
      "Rui Barros no longer has access to Platform launch.",
    );
    expect(role).not.toBeInTheDocument();
    await laterMessage();
    expect(screen.queryByText(told)).toBeNull();
  });

  it("still tells it when the removal here was refused as well", async () => {
    const opened = await refused("Jane Adeyemi", "Viewer");
    const { user } = opened;
    failNext({ status: 500, path: "/members/", method: "DELETE" });
    await user.click(
      screen.getByRole("button", { name: "Remove Jane Adeyemi" }),
    );
    await user.click(screen.getByRole("button", { name: "Remove" }));
    await screen.findByText(/could not be confirmed\. Something went wrong/u);
    await removeElsewhere(opened, people.jane.id);
    await expect(
      screen.findByText(/^Jane Adeyemi’s role .* You do not/u),
    ).resolves.toBeInTheDocument();
  });

  it.each(elsewhere)(
    "does not tell it again once %s is open",
    async (_place, target) => {
      const { router, role } = await refused("Rui Barros", "Viewer");
      await act(async () => router.navigate(target));
      expect(role).not.toBeInTheDocument();
      await laterMessage();
      expect(screen.queryByText(told)).toBeNull();
    },
  );

  it("still tells it when the page is read again from the start", async () => {
    const { services, role } = await refused("Rui Barros", "Viewer");
    // As when the reader's own access changes.
    holdRefusal("*/api/v1/initiatives", 403);
    act(() => {
      void services.queryClient.resetQueries();
    });
    await waitFor(() => {
      expect(role).not.toBeInTheDocument();
    });
    await expect(screen.findByText(told)).resolves.toBeInTheDocument();
  });

  it("says nothing of an old refusal while the role is saved again", async () => {
    const opened = await refused("Rui Barros", "Viewer");
    const { user, table, role } = opened;
    const { started } = holdRefusal(membership, 403, "put");
    await user.click(table.getByRole("button", change));
    await started;
    await removeElsewhere(opened, people.rui.id);
    await waitFor(() => {
      expect(role).not.toBeInTheDocument();
    });
    await laterMessage();
    expect(screen.queryByText(told)).toBeNull();
  });

  it("says nothing of an old refusal about a new choice", async () => {
    const opened = await refused("Rui Barros", "Viewer");
    const { user, table, role } = opened;
    await user.click(table.getByRole("button", { name: "Cancel" }));
    await user.selectOptions(role, "Viewer");
    await removeElsewhere(opened, people.rui.id);
    await waitFor(() => {
      expect(role).not.toBeInTheDocument();
    });
    await laterMessage();
    expect(screen.queryByText(told)).toBeNull();
  });

  it("leaves nothing to try when someone else chose the same role", async () => {
    const user = userEvent.setup();
    const { joe } = people;
    const app = await renderApp(platform);
    const table = await members("Platform launch");
    const role = table.getByRole("combobox", { name: "Role for Joe Santos" });
    await changeInitiativeRole(initiativeIds.platform, joe.id, "viewer");
    await user.selectOptions(role, "Viewer");
    await user.click(table.getByRole("button", change));
    await waitFor(() => {
      expect(table.queryByRole("button", change)).toBeNull();
    });
    expect(role).toHaveValue("viewer");
    await removeElsewhere(app, joe.id);
    await waitFor(() => {
      expect(role).not.toBeInTheDocument();
    });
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
