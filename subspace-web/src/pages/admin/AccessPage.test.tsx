import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { initiativeIds, people } from "@/mocks/fixtures/people.ts";
import { failNext } from "@/mocks/state.ts";
import { server } from "@/test/msw-server.ts";
import { get, json, request } from "@/test/mock-requests.ts";
import { renderApp } from "@/test/render.tsx";

const payments = `/admin/access?initiative=${initiativeIds.payments}`;

async function members(initiative: string) {
  return within(
    await screen.findByRole("region", { name: `Members of ${initiative}` }),
  );
}

function problem(status: number, extra: Record<string, unknown> = {}) {
  return HttpResponse.json(
    { type: "about:blank", title: "Problem", status, ...extra },
    { status, headers: { "Content-Type": "application/problem+json" } },
  );
}

/** Fails reads of `initiativeId`'s roster, or of every initiative, `times` times. */
function failing(path: string, status: number, times: number) {
  let failures = times;

  return http.get(path, ({ params }) => {
    const id = params["id"];

    if (failures === 0 || (id !== undefined && id !== initiativeIds.payments))
      return;

    failures -= 1;

    return problem(status, { detail: "The mock API failed on purpose." });
  });
}

/** The Payments roster's version now. */
async function paymentsVersion() {
  const roster = await json<{ version: number }>(
    await get(`/initiatives/${initiativeIds.payments}/members`),
  );

  return roster.version;
}

describe("the Access page", () => {
  it("links empty access to the initiative creation form", async () => {
    const user = userEvent.setup();
    server.use(
      http.get("*/api/v1/initiatives", () =>
        HttpResponse.json({ items: [], nextCursor: null }),
      ),
    );
    await renderApp("/admin/access");

    await screen.findByRole("heading", { name: "No initiatives" });
    await user.click(
      within(screen.getByRole("main")).getByRole("link", {
        name: "New initiative",
      }),
    );
    await expect(
      screen.findByRole("textbox", { name: "Initiative name" }),
    ).resolves.toBeVisible();
  });

  it("shows the first initiative and who reaches it", async () => {
    const { container } = await renderApp("/admin/access");

    await expect(
      screen.findByRole("heading", { level: 2, name: "Mobile client" }),
    ).resolves.toBeVisible();

    const table = await members("Mobile client");

    expect(
      table.getByRole("combobox", { name: "Role for Ines Duarte" }),
    ).toHaveDisplayValue("Viewer");
    expect(screen.getByText(/Owner: Jonas Weber\./u)).toBeVisible();
    expect(
      within(screen.getByRole("main")).getByRole("button", {
        name: /^Mobile client/u,
        pressed: true,
      }),
    ).toBeVisible();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("selects an initiative from the tree and keeps it in the address", async () => {
    const user = userEvent.setup();
    const { router } = await renderApp("/admin/access");

    await members("Mobile client");
    await user.click(
      within(screen.getByRole("main")).getByRole("button", {
        name: /^Payments/u,
      }),
    );

    await waitFor(() => {
      expect(router.state.location.search).toMatchObject({
        initiative: initiativeIds.payments,
      });
    });
    expect(
      screen.getByRole("list", { name: "Sub-initiatives of Platform launch" }),
    ).toBeVisible();
    await members("Payments");
  });

  it("shows owners above, roles set here and inherited roles", async () => {
    const { container } = await renderApp(payments);
    const table = await members("Payments");

    expect(table.getByRole("row", { name: /Ada Kim/u })).toHaveTextContent(
      "as owner of Platform launch",
    );
    expect(
      table.getByRole("combobox", { name: "Role for Noor Haddad" }),
    ).toHaveAccessibleDescription(
      "Set here. Replaces Viewer from Platform launch.",
    );
    expect(table.getByRole("row", { name: /Rui Barros/u })).toHaveTextContent(
      "from Platform launch",
    );
    expect(
      screen.getByText(
        /Ada Kim owns Platform launch, so is a contributor here\./u,
      ),
    ).toBeVisible();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("changes a role and says so", async () => {
    const user = userEvent.setup();

    await renderApp(payments);

    const table = await members("Payments");

    await user.selectOptions(
      table.getByRole("combobox", { name: "Role for Noor Haddad" }),
      "Viewer",
    );
    await user.click(table.getByRole("button", { name: "Change" }));

    await expect(
      screen.findByText("Noor Haddad is now a viewer in Payments."),
    ).resolves.toBeVisible();
  });

  it("asks before removing, and says what is left", async () => {
    const user = userEvent.setup();

    await renderApp(payments);

    const table = await members("Payments");

    await user.click(table.getByRole("button", { name: "Remove Noor Haddad" }));
    expect(table.getByText("Remove Noor Haddad?")).toBeVisible();
    expect(table.getByRole("button", { name: "Remove" })).toHaveFocus();

    await user.click(table.getByRole("button", { name: "Cancel" }));
    expect(
      table.getByRole("button", { name: "Remove Noor Haddad" }),
    ).toHaveFocus();

    await user.click(table.getByRole("button", { name: "Remove Noor Haddad" }));
    await user.click(table.getByRole("button", { name: "Remove" }));

    await expect(
      screen.findByText(
        "Noor Haddad is now a viewer in Payments, from Platform launch.",
      ),
    ).resolves.toBeVisible();
    await waitFor(() => {
      expect(
        table.getByRole("row", { name: /Noor Haddad/u }),
      ).toHaveTextContent("from Platform launch");
    });
  });

  it("sets a role here for someone who inherits one", async () => {
    const user = userEvent.setup();

    await renderApp(payments);

    const table = await members("Payments");

    await user.click(
      table.getByRole("button", { name: "Set a role here for Rui Barros" }),
    );

    const drawer = await screen.findByRole("dialog", {
      name: "Give Rui Barros access",
    });

    await user.click(within(drawer).getByRole("radio", { name: /Viewer/u }));
    await user.click(
      within(drawer).getByRole("button", { name: "Give access" }),
    );

    const notice = await screen.findByText(
      /Rui Barros can now view Payments\./u,
    );

    await waitFor(() => {
      expect(notice.closest("output")).toHaveFocus();
    });
    await waitFor(() => {
      expect(
        table.getByRole("combobox", { name: "Role for Rui Barros" }),
      ).toHaveDisplayValue("Viewer");
    });
  });

  it("asks before discarding a chosen person", async () => {
    const user = userEvent.setup();

    await renderApp(`/admin/access?initiative=${initiativeIds.research}`);
    await user.click(await screen.findByRole("button", { name: "Add person" }));

    const drawer = await screen.findByRole("dialog", { name: "Give access" });

    await user.selectOptions(
      within(drawer).getByRole("combobox", { name: "Person" }),
      "Mei Lin (mei.lin@example.test)",
    );
    await user.click(within(drawer).getByRole("button", { name: "Cancel" }));

    expect(within(drawer).getByRole("alert")).toHaveTextContent(
      "Discard this access change? What you entered is lost.",
    );

    await user.click(within(drawer).getByRole("button", { name: "Discard" }));

    expect(
      screen.queryByRole("dialog", { name: "Give access" }),
    ).not.toBeInTheDocument();
  });

  it("adds a person, and the awaiting count follows", async () => {
    const user = userEvent.setup();

    await renderApp(`/admin/access?initiative=${initiativeIds.research}`);

    await expect(
      screen.findByRole("heading", { name: "No members yet" }),
    ).resolves.toBeVisible();
    await expect(
      screen.findByRole("link", { name: /Admin.*2.*awaiting access/u }),
    ).resolves.toBeVisible();
    await user.click(screen.getByRole("button", { name: "Add person" }));

    const drawer = await screen.findByRole("dialog", { name: "Give access" });

    await user.selectOptions(
      within(drawer).getByRole("combobox", { name: "Person" }),
      "Mei Lin (mei.lin@example.test)",
    );
    await user.click(
      within(drawer).getByRole("button", { name: "Give access" }),
    );

    await expect(
      screen.findByText("Mei Lin can now contribute to Research."),
    ).resolves.toBeVisible();
    await members("Research");
    await expect(
      screen.findByRole("link", { name: /Admin.*1.*awaiting access/u }),
    ).resolves.toBeVisible();
  });

  it("marks the person field when the API refuses the person", async () => {
    const user = userEvent.setup();

    server.use(
      http.put("*/api/v1/initiatives/:id/members/:userId", () =>
        problem(422, {
          detail: "Some fields need attention.",
          errors: { userId: ["Choose someone who has signed in."] },
        }),
      ),
    );
    await renderApp(`/admin/access?initiative=${initiativeIds.research}`);
    await screen.findByRole("heading", { name: "No members yet" });
    await user.click(screen.getByRole("button", { name: "Add person" }));

    const drawer = await screen.findByRole("dialog", { name: "Give access" });
    const person = within(drawer).getByRole("combobox", { name: "Person" });

    await user.selectOptions(person, "Mei Lin (mei.lin@example.test)");
    await user.click(
      within(drawer).getByRole("button", { name: "Give access" }),
    );

    await expect(within(drawer).findByRole("alert")).resolves.toHaveTextContent(
      "Choose someone who has signed in.",
    );
    expect(person).toHaveAttribute("aria-invalid", "true");
  });

  it("asks again when the membership changed after the confirmation", async () => {
    const user = userEvent.setup();
    const { services } = await renderApp(payments);
    const table = await members("Payments");
    const rui = `/initiatives/${initiativeIds.payments}/members/${people.rui.id}`;

    await user.click(
      table.getByRole("button", { name: "Set a role here for Rui Barros" }),
    );

    const drawer = await screen.findByRole("dialog", {
      name: "Give Rui Barros access",
    });

    // Another administrator makes Rui a viewer; the page reads it. The
    // table sits behind the open drawer, hidden from assistive tools.
    await request(rui, {
      method: "PUT",
      body: { role: "viewer", version: await paymentsVersion() },
    });
    await services.queryClient.invalidateQueries();
    await waitFor(() => {
      expect(
        table.getByRole("combobox", {
          name: "Role for Rui Barros",
          hidden: true,
        }),
      ).toHaveDisplayValue("Viewer");
    });
    await user.click(
      within(drawer).getByRole("button", { name: "Give access" }),
    );
    await expect(
      within(drawer).findByText(
        "Rui Barros is already a viewer in Payments. Choose Change role to make them a contributor.",
      ),
    ).resolves.toBeVisible();

    // Then removes Rui's role here.
    await request(`${rui}?version=${String(await paymentsVersion())}`, {
      method: "DELETE",
    });
    await services.queryClient.invalidateQueries();
    await waitFor(() => {
      expect(
        table.queryByRole("combobox", {
          name: "Role for Rui Barros",
          hidden: true,
        }),
      ).toBeNull();
    });
    await user.click(
      within(drawer).getByRole("button", { name: "Change role" }),
    );

    await expect(
      within(drawer).findByText(
        "Someone else changed this access meanwhile. Rui Barros no longer has access to Payments. Choose Change role to make them a contributor.",
      ),
    ).resolves.toBeVisible();
    expect(
      table.queryByRole("combobox", {
        name: "Role for Rui Barros",
        hidden: true,
      }),
    ).toBeNull();

    await user.click(
      within(drawer).getByRole("button", { name: "Change role" }),
    );
    await waitFor(() => {
      expect(
        table.getByRole("combobox", {
          name: "Role for Rui Barros",
          hidden: true,
        }),
      ).toHaveDisplayValue("Contributor");
    });
  });

  it("shows a conflict and keeps the choice to confirm again", async () => {
    const user = userEvent.setup();

    await renderApp(payments);

    const table = await members("Payments");

    failNext({ status: 409, path: "/members/", method: "PUT" });
    await user.selectOptions(
      table.getByRole("combobox", { name: "Role for Noor Haddad" }),
      "Viewer",
    );
    await user.click(table.getByRole("button", { name: "Change" }));

    await expect(table.findByRole("alert")).resolves.toHaveTextContent(
      "Someone else changed this initiative’s access",
    );
    // What was chosen stays, beside the saved role, until it is saved.
    await waitFor(() => {
      expect(table.getByRole("button", { name: "Change" })).toBeEnabled();
    });
    expect(
      table.getByText(
        "Change Noor Haddad’s role in Payments from “Contributor” to “Viewer”?",
      ),
    ).toBeVisible();
  });

  it("says when the roster cannot be read", async () => {
    const user = userEvent.setup();

    server.use(failing("*/api/v1/initiatives/:id/members", 500, 3));

    const { container } = await renderApp(payments);
    const retry = await screen.findByRole("button", { name: "Try again" });

    await expect(axe(container)).resolves.toHaveNoViolations();
    await user.click(retry);
    await members("Payments");
  });

  it("says when the initiatives cannot be read", async () => {
    // Both the sidebar filter and Access read the directory, with retries.
    server.use(http.get("*/api/v1/initiatives", () => problem(503)));

    await renderApp("/admin/access");

    await expect(
      within(await screen.findByRole("main")).findByRole("button", {
        name: "Try again",
      }),
    ).resolves.toBeVisible();
  });

  it("works the same in organisation mode", async () => {
    await renderApp(payments, { api: "organisation" });

    const table = await members("Payments");

    expect(
      table.getByRole("combobox", { name: "Role for Noor Haddad" }),
    ).toBeVisible();
  });

  it("is closed to people who are not administrators", async () => {
    const { container } = await renderApp("/admin/access", {
      persona: "contributor",
    });

    await expect(
      screen.findByRole("heading", { name: "You can’t see this page" }),
    ).resolves.toBeVisible();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });
});
