import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";

import { failNext, setLatency } from "@/mocks/state.ts";
import { initiativeIds } from "@/mocks/fixtures/people.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

/** Overrides the page's roster read and leaves the rail's count alone. */
function overridePeopleView(reply: () => Response | undefined) {
  return http.get("*/api/v1/users", ({ request }) => {
    const search = new URL(request.url).searchParams;

    if (search.get("view") !== "initiativeAccess" || search.has("membership"))
      return;

    return reply();
  });
}

/** Fails the page's own read of the people `times` times. */
function failingPeopleView(times: number) {
  let failures = times;

  return overridePeopleView(() => {
    if (failures === 0) return;

    failures -= 1;

    return HttpResponse.json(
      {
        type: "about:blank",
        title: "Failed",
        status: 500,
        detail: "The mock API failed on purpose.",
      },
      {
        status: 500,
        headers: { "Content-Type": "application/problem+json" },
      },
    );
  });
}

async function peopleTable() {
  const heading = await screen.findByRole("heading", { name: /^People \d/u });
  const section = heading.closest("section");

  if (section === null) throw new Error("No People section");

  return within(section);
}

function awaiting() {
  const section = screen
    .getByRole("heading", { name: /^Awaiting access/u })
    .closest("section");

  if (section === null) throw new Error("No Awaiting access section");

  return within(section);
}

describe("the People page", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("lists everyone, and who awaits access", async () => {
    const { container } = await renderApp("/admin/people");

    await peopleTable();
    expect(
      screen.getByRole("heading", { name: "Awaiting access 2" }),
    ).toBeVisible();
    expect(screen.getByRole("heading", { name: "People 9" })).toBeVisible();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("shows what each person reaches, and where from", async () => {
    await renderApp("/admin/people");

    const table = await peopleTable();

    expect(
      table.getByRole("list", { name: "Access for Jonas Weber" }),
    ).toHaveTextContent(/Payments · Owner \(contributor\)/u);
    expect(
      table.getByRole("list", { name: "Access for Rui Barros" }),
    ).toHaveTextContent("from Platform launch");
    expect(table.getByRole("row", { name: /Ines Duarte/u })).toHaveTextContent(
      "Never",
    );
  });

  it("shows an administrator without a Change button", async () => {
    await renderApp("/admin/people");

    const table = await peopleTable();

    expect(table.getByRole("row", { name: /Ada Kim/u })).toHaveTextContent(
      "Administrator · every initiative",
    );
    expect(
      table.queryByRole("button", { name: "Change access for Ada Kim" }),
    ).not.toBeInTheDocument();
  });

  it("shows another administrator and omits them from people awaiting access", async () => {
    server.use(
      overridePeopleView(() =>
        HttpResponse.json({
          items: [
            {
              id: "00000000-0000-4000-8000-000000000101",
              kind: "human",
              displayName: "Blair Admin",
              initiativeMemberships: [],
              ownedInitiativeIds: [],
              isAdmin: true,
              isAdminForAllSignIns: true,
            },
            {
              id: "00000000-0000-4000-8000-000000000102",
              kind: "human",
              displayName: "Casey Admin",
              initiativeMemberships: [],
              ownedInitiativeIds: [],
              isAdmin: true,
              isAdminForAllSignIns: false,
            },
            {
              id: "00000000-0000-4000-8000-000000000103",
              kind: "human",
              displayName: "Jamie Admin",
              initiativeMemberships: [
                { initiativeId: initiativeIds.platform, role: "viewer" },
              ],
              ownedInitiativeIds: [],
              isAdmin: true,
              isAdminForAllSignIns: false,
            },
          ],
          nextCursor: null,
        }),
      ),
    );

    await renderApp("/admin/people");

    const table = await peopleTable();
    const row = table.getByRole("row", { name: /Blair Admin/u });
    expect(row).toHaveTextContent("Administrator · every initiative");
    expect(table.getByRole("row", { name: /Jamie Admin/u })).toHaveTextContent(
      /Administrator.*Platform launch · Viewer/u,
    );
    const entraOnly = table.getByRole("row", { name: /Casey Admin/u });
    expect(entraOnly).toHaveTextContent(
      "Administrator · every initiative with Entra sign-in",
    );
    expect(
      within(entraOnly).getByRole("button", {
        name: "Change access for Casey Admin",
      }),
    ).toBeVisible();
    expect(awaiting().getByText("Casey Admin")).toBeVisible();
  });

  it("shows a loading state, then the people", async () => {
    setLatency(150);
    await renderApp("/admin/people");

    await expect(screen.findByText("Loading people")).resolves.toBeVisible();
    await peopleTable();
    expect(screen.queryByText("Loading people")).not.toBeInTheDocument();
  });

  it("says when the people cannot be read, and tries again", async () => {
    const user = userEvent.setup();

    server.use(failingPeopleView(3));

    const { container } = await renderApp("/admin/people");

    const retry = await screen.findByRole("button", { name: "Try again" });

    await expect(axe(container)).resolves.toHaveNoViolations();
    await user.click(retry);
    await peopleTable();
  });

  it("filters the table", async () => {
    const user = userEvent.setup();

    await renderApp("/admin/people");

    const table = await peopleTable();

    await user.type(
      table.getByRole("searchbox", { name: "Filter people" }),
      "noor",
    );
    expect(table.getAllByRole("row")).toHaveLength(2);
    await user.clear(table.getByRole("searchbox", { name: "Filter people" }));
    await user.type(
      table.getByRole("searchbox", { name: "Filter people" }),
      "zzz",
    );
    expect(table.getByText("Nobody matches that filter.")).toBeVisible();
  });

  it("dismisses someone awaiting access on this device only", async () => {
    const user = userEvent.setup();

    await renderApp("/admin/people");
    await peopleTable();
    await user.click(
      awaiting().getByRole("button", {
        name: "Dismiss Mei Lin on this device",
      }),
    );

    expect(
      screen.getByRole("heading", { name: "Awaiting access 1" }),
    ).toBeVisible();
    expect(awaiting().getByText(/1 dismissed on this device/u)).toBeVisible();
    expect(
      globalThis.localStorage.getItem("subspace.admin.dismissedAccess"),
    ).toContain("00000000-0000-4000-8000-000000000005");

    await user.click(
      awaiting().getByRole("button", { name: "Show them again" }),
    );
    expect(
      screen.getByRole("heading", { name: "Awaiting access 2" }),
    ).toBeVisible();
  });

  it("exports the people as CSV", async () => {
    const user = userEvent.setup();
    const blobs: Blob[] = [];

    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: (blob: Blob) => {
        blobs.push(blob);

        return "blob:example";
      },
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: () => undefined,
    });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockReturnValue(undefined);

    await renderApp("/admin/people");
    await peopleTable();
    await user.click(screen.getByRole("button", { name: "Export" }));

    expect(blobs).toHaveLength(1);

    const [blob = new Blob()] = blobs;
    const text = await blob.text();

    expect(text.split("\r\n")[0]).toBe(
      "Name,Username,Email,Access,Last active",
    );
    expect(text).toContain(
      "Ada Kim,ada.kim@example.test,ada.kim@example.test,Administrator (every initiative)",
    );
  });

  it("gives someone awaiting access a role, and focuses the result", async () => {
    const user = userEvent.setup();

    await renderApp("/admin/people");
    await peopleTable();
    await user.click(
      awaiting().getByRole("button", { name: "Give access to Mei Lin" }),
    );

    const drawer = await screen.findByRole("dialog", {
      name: "Give Mei Lin access",
    });

    await user.click(
      within(drawer).getByRole("button", { name: "Give access" }),
    );
    expect(within(drawer).getByRole("alert")).toHaveTextContent(
      "Choose an initiative.",
    );

    await user.selectOptions(
      within(drawer).getByRole("combobox", { name: "Initiative" }),
      "Research",
    );
    await user.click(within(drawer).getByRole("radio", { name: /Viewer/u }));
    await user.click(
      within(drawer).getByRole("button", { name: "Give access" }),
    );

    const notice = await screen.findByText("Mei Lin can now view Research.");

    await waitFor(() => {
      expect(notice.closest("output")).toHaveFocus();
    });
    await expect(
      screen.findByRole("heading", { name: "Awaiting access 1" }),
    ).resolves.toBeVisible();
    await expect(
      screen.findByRole("link", { name: /Admin.*1.*awaiting access/u }),
    ).resolves.toBeVisible();
  });

  it("shows a conflict and keeps the choices", async () => {
    const user = userEvent.setup();

    await renderApp("/admin/people");
    await peopleTable();
    await user.click(
      awaiting().getByRole("button", { name: "Give access to Tom Okafor" }),
    );

    const drawer = await screen.findByRole("dialog");

    await user.selectOptions(
      within(drawer).getByRole("combobox", { name: "Initiative" }),
      "Research",
    );
    failNext({ status: 409, path: "/members/", method: "PUT" });
    await user.click(
      within(drawer).getByRole("button", { name: "Give access" }),
    );

    await expect(within(drawer).findByRole("alert")).resolves.toHaveTextContent(
      "Someone else changed this initiative’s access",
    );
    expect(
      within(drawer).getByRole("combobox", { name: "Initiative" }),
    ).toHaveDisplayValue("Research");
    expect(screen.getByRole("dialog")).toBeVisible();
  });

  it("shows a field error from the API beside the role", async () => {
    const user = userEvent.setup();

    server.use(
      http.put("*/api/v1/initiatives/:id/members/:userId", () =>
        HttpResponse.json(
          {
            type: "about:blank",
            title: "Invalid",
            status: 422,
            detail: "Some fields need attention.",
            errors: { role: ["Choose viewer or contributor."] },
          },
          {
            status: 422,
            headers: { "Content-Type": "application/problem+json" },
          },
        ),
      ),
    );

    await renderApp("/admin/people");
    await peopleTable();
    await user.click(
      awaiting().getByRole("button", { name: "Give access to Tom Okafor" }),
    );

    const drawer = await screen.findByRole("dialog");

    await user.selectOptions(
      within(drawer).getByRole("combobox", { name: "Initiative" }),
      "Research",
    );
    await user.click(
      within(drawer).getByRole("button", { name: "Give access" }),
    );

    await expect(
      within(drawer).findByText("Choose viewer or contributor."),
    ).resolves.toBeVisible();
  });

  it("asks before replacing a role, then changes it", async () => {
    const user = userEvent.setup();

    await renderApp("/admin/people");

    const table = await peopleTable();

    await user.click(
      table.getByRole("button", { name: "Change access for Noor Haddad" }),
    );

    const drawer = await screen.findByRole("dialog", { name: /Noor Haddad/u });

    const platform = await within(drawer).findByRole("combobox", {
      name: "Platform launch",
    });

    expect(platform).toHaveDisplayValue("Viewer");
    await user.selectOptions(platform, "Contributor");
    await user.click(within(drawer).getByRole("button", { name: "Change" }));

    await expect(
      within(drawer).findByText(
        "Noor Haddad is now a contributor in Platform launch.",
      ),
    ).resolves.toBeVisible();
    await user.click(within(drawer).getByRole("button", { name: "Done" }));
    await waitFor(() => {
      expect(
        table.getByRole("list", { name: "Access for Noor Haddad" }),
      ).toHaveTextContent("Platform launch · Contributor");
    });
  });

  it("explains an owner's line and leaves it alone", async () => {
    const user = userEvent.setup();

    const { container } = await renderApp("/admin/people");
    const table = await peopleTable();

    await user.click(
      table.getByRole("button", { name: "Change access for Jonas Weber" }),
    );

    const drawer = await screen.findByRole("dialog", { name: /Jonas Weber/u });

    await expect(
      within(drawer).findAllByText(/Can’t be changed here\./u),
    ).resolves.toHaveLength(2);
    expect(
      within(drawer).queryByRole("combobox", { name: "Mobile client" }),
    ).not.toBeInTheDocument();
    expect(
      within(drawer).getByRole("combobox", { name: "Research" }),
    ).toHaveDisplayValue("No access");
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("shows a refused change under its line in the Change drawer", async () => {
    const user = userEvent.setup();

    const { container } = await renderApp("/admin/people");
    const table = await peopleTable();

    await user.click(
      table.getByRole("button", { name: "Change access for Rui Barros" }),
    );

    const drawer = await screen.findByRole("dialog", { name: /Rui Barros/u });

    const payments = await within(drawer).findByRole("combobox", {
      name: "Payments",
    });

    expect(payments).toHaveDisplayValue("Contributor from Platform launch");
    failNext({ status: 409, path: "/members/", method: "PUT" });
    await user.selectOptions(payments, "Viewer");
    await user.click(within(drawer).getByRole("button", { name: "Change" }));

    await expect(within(drawer).findByRole("alert")).resolves.toHaveTextContent(
      "Someone else changed this initiative’s access while you were working.",
    );
    // What was chosen stays, beside the saved role, until it is saved.
    expect(payments).toHaveDisplayValue("Viewer");
    expect(
      within(drawer).getByText(
        /from “Contributor from Platform launch” to “Viewer”\?$/u,
      ),
    ).toBeVisible();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("says which lines of the Change drawer did not load", async () => {
    const user = userEvent.setup();

    await renderApp("/admin/people");

    const table = await peopleTable();

    failNext({ status: 403, path: "/members", method: "GET" });
    await user.click(
      table.getByRole("button", { name: "Change access for Ines Duarte" }),
    );

    const drawer = await screen.findByRole("dialog", { name: /Ines Duarte/u });

    await expect(
      within(drawer).findAllByText("Not loaded"),
    ).resolves.not.toHaveLength(0);
    expect(within(drawer).getAllByRole("alert")[0]).toBeVisible();
  });

  it("opens Give access when the address asks, and clears only that", async () => {
    const { router } = await renderApp("/admin/people?project=PLAT&grant=true");

    await expect(
      screen.findByRole("dialog", { name: "Give access" }),
    ).resolves.toBeVisible();
    await waitFor(() => {
      expect(router.state.location.href).toBe("/admin/people?project=PLAT");
    });
  });

  it("is closed to people who are not administrators", async () => {
    await renderApp("/admin/people", { persona: "viewer" });

    await expect(
      screen.findByRole("heading", { name: "You can’t see this page" }),
    ).resolves.toBeVisible();
    expect(
      screen.getByText(
        "Only Subspace administrators manage people and initiative access. Administrators are set outside this app.",
      ),
    ).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Go to My issues" }),
    ).toHaveAttribute("href", "/issues/mine");
    expect(
      screen.getByRole("heading", { level: 1, name: "Administration" }),
    ).toBeVisible();
  });
});
