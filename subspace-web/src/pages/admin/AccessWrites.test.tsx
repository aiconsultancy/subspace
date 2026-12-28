import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http } from "msw";
import { describe, expect, it, onTestFinished } from "vitest";

import { initiativeIds, people } from "@/mocks/fixtures/people.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

const membership = "*/api/v1/initiatives/:id/members/:userId";

/** The members of Platform launch, by name. */
async function openMembers() {
  const user = userEvent.setup();

  await renderApp(`/admin/access?initiative=${initiativeIds.platform}`);

  const table = within(
    await screen.findByRole("region", { name: "Members of Platform launch" }),
  );

  const row = (name: string) =>
    within(table.getByRole("row", { name: new RegExp(name, "u") }));

  return {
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
});
