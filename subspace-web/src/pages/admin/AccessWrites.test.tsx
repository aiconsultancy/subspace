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
    await user.click(
      within(screen.getByRole("main")).getByRole("button", {
        name: /^Mobile client/u,
      }),
    );
    release();
    await expect(table.findByRole("alert")).resolves.toHaveTextContent(
      "Refused.",
    );
    await laterMessage();
    expect(screen.queryByText(/was not changed\./u)).toBeNull();
  });

  it("keep a person's row off when the page is left and opened again", async () => {
    const { started, release } = holdRefusal(membership, 403, "delete");
    const { router, remove } = await openMembers();
    const role = { name: "Role for Rui Barros" };

    await remove("Rui Barros");
    await started;
    await act(async () => router.navigate({ to: "/admin/people" }));
    await waitFor(() => {
      expect(screen.queryByRole("combobox", role)).toBeNull();
    });
    await act(async () =>
      router.navigate({
        to: "/admin/access",
        search: { initiative: initiativeIds.platform },
      }),
    );
    await expect(screen.findByRole("combobox", role)).resolves.toBeDisabled();
    release();
    await waitFor(() => {
      expect(screen.getByRole("combobox", role)).toBeEnabled();
    });
  });

  it("leave the person's row on in another initiative", async () => {
    const { started } = holdRefusal(membership, 403, "delete");
    const { user, remove } = await openMembers();

    await remove("Rui Barros");
    await started;
    await user.click(
      within(screen.getByRole("main")).getByRole("button", {
        name: /^Mobile client/u,
      }),
    );
    await expect(
      screen.findByRole("combobox", { name: "Role for Rui Barros" }),
    ).resolves.toBeEnabled();
  });

  it("still say why a removal was refused once the next one is saved", async () => {
    const { release } = holdRefusal(
      membership.replace(":userId", people.rui.id),
      403,
      "delete",
    );

    const { remove } = await openMembers();
    await remove("Rui Barros");
    await remove("Noor Haddad");
    release();

    const said = await screen.findByText(
      /Noor Haddad no longer has access to Platform launch\.$/u,
    );

    expect(said).toHaveTextContent(
      /^Rui Barros’s role in Platform launch was not changed\. Refused\. /u,
    );
    expect(said.parentElement).toHaveClass("border-danger/45");
    await waitFor(() => {
      expect(said.parentElement).toHaveFocus();
    });
  });

  it("still say why a removal was refused once access is given", async () => {
    const { release } = holdRefusal(membership, 403, "delete");
    const { user, remove } = await openMembers();

    await remove("Rui Barros");
    await user.click(screen.getByRole("button", { name: "Add person" }));

    const drawer = within(
      await screen.findByRole("dialog", { name: "Give access" }),
    );

    await user.selectOptions(
      drawer.getByRole("combobox", { name: "Person" }),
      people.mei.id,
    );
    await user.click(drawer.getByRole("button", { name: "Give access" }));
    release();
    await expect(
      screen.findByText(/^Rui Barros.* was not changed\. Refused\. Mei Lin/u),
    ).resolves.toBeInTheDocument();
  });

  it("send one removal for a double click", async () => {
    const sent: string[] = [];

    server.events.on("request:start", ({ request }) => {
      sent.push(request.method);
    });
    onTestFinished(() => {
      server.events.removeAllListeners();
    });

    const { user, table } = await openMembers();

    await user.click(table.getByRole("button", { name: "Remove Rui Barros" }));

    const confirm = table.getByRole("button", { name: "Remove" });

    // Both presses come before the page is drawn again.
    act(() => {
      confirm.click();
      confirm.click();
    });
    await screen.findByText(
      "Rui Barros no longer has access to Platform launch.",
    );
    expect(sent.filter((method) => method === "DELETE")).toHaveLength(1);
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
    expect(
      table.getByRole("combobox", { name: "Role for Rui Barros" }),
    ).toBeDisabled();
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
    await user.click(
      within(screen.getByRole("main")).getByRole("button", {
        name: /^Mobile client/u,
      }),
    );
    await screen.findByRole("region", { name: "Members of Mobile client" });
    release();
    await screen.findByText(
      "Rui Barros’s role in Platform launch was not changed. Refused.",
    );
    // It is a message, not this page's notice.
    expect(
      within(screen.getByRole("main")).queryByText(/was not changed\./u),
    ).toBeNull();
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
