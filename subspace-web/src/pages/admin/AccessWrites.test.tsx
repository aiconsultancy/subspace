import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http } from "msw";
import { describe, expect, it, onTestFinished } from "vitest";

import { initiativeIds, people } from "@/mocks/fixtures/people.ts";
import { holdRefusal } from "@/test/held-refusal.ts";
import { server } from "@/test/msw-server.ts";
import { laterMessage } from "@/test/person-access.ts";
import { renderApp } from "@/test/render.tsx";

const membership = "*/api/v1/initiatives/:id/members/:userId";

/** An initiative's members, by name. */
async function openMembers(
  initiative = "Platform launch",
  search = `?initiative=${initiativeIds.platform}`,
) {
  const user = userEvent.setup();

  const app = await renderApp(`/admin/access${search}`);

  const table = within(
    await screen.findByRole("region", { name: `Members of ${initiative}` }),
  );

  const row = (name: string) =>
    within(table.getByRole("row", { name: new RegExp(name, "u") }));

  return {
    ...app,
    user,
    table,
    choose: async (name: string, chosen: string) => {
      const role = row(name).getByRole("combobox");

      await user.selectOptions(role, chosen);
      await user.click(row(name).getByRole("button", { name: "Change" }));

      return role;
    },
    remove: async (name: string) => {
      await user.click(row(name).getByRole("button", { name: /^Remove/u }));
      await user.click(row(name).getByRole("button", { name: "Remove" }));
    },
  };
}

describe("changes to an initiative's members", () => {
  it("are all saved when confirmed before the first is answered", async () => {
    const { promise: held, resolve: release } = Promise.withResolvers<void>();

    server.use(
      http.put(membership, async () => {
        await held;
      }),
    );

    const { table, choose } = await openMembers();
    const rui = await choose("Rui Barros", "Viewer");
    const noor = await choose("Noor Haddad", "Contributor");
    const jane = await choose("Jane Adeyemi", "Viewer");

    release();
    await waitFor(() => {
      expect(table.queryByRole("button", { name: "Change" })).toBeNull();
    });
    expect(table.queryByRole("alert")).toBeNull();
    expect(rui).toHaveValue("viewer");
    expect(noor).toHaveValue("contributor");
    expect(jane).toHaveValue("viewer");
  });

  it("are said to be saved on the page, not in the row as well", async () => {
    const { table, choose } = await openMembers();

    await choose("Rui Barros", "Viewer");
    await screen.findByText("Rui Barros is now a viewer in Platform launch.");
    expect(table.queryByText(/^Saved/u)).toBeNull();
  });

  it("are refused in the row alone when the open initiative is chosen", async () => {
    const { started, release } = holdRefusal(membership, 403, "put");
    // The address does not say which one is open.
    const { user, table, choose } = await openMembers("Mobile client", "");

    await choose("Rui Barros", "Viewer");
    await started;
    await user.click(screen.getByRole("button", { name: /^Mobile client/u }));
    release();
    await expect(table.findByRole("alert")).resolves.toHaveTextContent(
      "Refused.",
    );
    await laterMessage();
    expect(screen.queryByText(/was not changed\./u)).toBeNull();
  });

  it("leave focus where it was moved to before a removal is answered", async () => {
    const { promise: held, resolve: release } = Promise.withResolvers<void>();

    onTestFinished(() => {
      release();
    });
    server.use(
      http.delete(membership, async () => {
        await held;
      }),
    );

    const { user, table, remove } = await openMembers();
    await remove("Rui Barros");
    await user.click(table.getByRole("combobox", { name: /Noor Haddad/u }));
    release();
    await screen.findByText(
      "Rui Barros no longer has access to Platform launch.",
    );
    expect(table.getByRole("combobox", { name: /Noor Haddad/u })).toHaveFocus();
  });

  it("move focus from a removed row to what came of it", async () => {
    const { remove } = await openMembers();

    await remove("Rui Barros");
    await waitFor(() => {
      expect(document.activeElement).toHaveTextContent(
        /^Rui Barros no longer has access to Platform launch\.$/u,
      );
    });
  });

  it("keep a person's row off until their own removal is answered", async () => {
    const rui = Promise.withResolvers<void>();
    const noor = Promise.withResolvers<void>();

    onTestFinished(() => {
      rui.resolve();
      noor.resolve();
    });
    server.use(
      http.delete(membership.replace(":userId", people.rui.id), async () => {
        await rui.promise;
      }),
      http.delete(membership.replace(":userId", people.noor.id), async () => {
        await noor.promise;
      }),
    );

    const { table, remove } = await openMembers();
    await remove("Rui Barros");
    await remove("Noor Haddad");
    rui.resolve();
    await waitFor(() => {
      expect(table.queryByText("Rui Barros")).toBeNull();
    });
    const role = table.getByRole("combobox", { name: "Role for Noor Haddad" });
    expect(role).toBeDisabled();
    expect(
      table.getByRole("button", { name: "Remove Noor Haddad" }),
    ).toBeDisabled();
    noor.resolve();
    await waitFor(() => {
      expect(role).not.toBeInTheDocument();
    });
  });

  it("tell why a removal was refused, not on the initiative opened since", async () => {
    const { started, release } = holdRefusal(membership, 403, "delete");
    const { user, remove } = await openMembers();

    await remove("Rui Barros");
    await started;
    await user.click(screen.getByRole("button", { name: /^Mobile client/u }));
    await screen.findByRole("region", { name: "Members of Mobile client" });
    release();
    await screen.findByText(
      "Rui Barros’s role in Platform launch was not changed. Refused.",
    );
    expect(screen.queryByText("Refused.")).toBeNull();
  });

  it("tell why a removal was refused once the page is left", async () => {
    const { started, release } = holdRefusal(membership, 403, "delete");
    const { router, remove } = await openMembers();

    await remove("Rui Barros");
    await started;
    await act(async () => router.navigate({ to: "/admin/people" }));
    release();
    await expect(
      screen.findByText(
        "Rui Barros’s role in Platform launch was not changed. Refused.",
      ),
    ).resolves.toBeInTheDocument();
  });

  it("tell nobody else why a removal was refused", async () => {
    const { started, release } = holdRefusal(membership, 403, "delete");
    const { router, services, remove } = await openMembers();

    await remove("Rui Barros");
    await started;
    await act(async () => router.navigate({ to: "/admin/people" }));
    services.sessionResets.run();
    release();
    await laterMessage();
    expect(screen.queryByText(/was not changed\./u)).toBeNull();
  });
});
