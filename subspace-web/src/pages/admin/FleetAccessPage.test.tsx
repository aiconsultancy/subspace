import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { exampleFleet, trainingFleet } from "@/mocks/fixtures/fleets.ts";
import { people } from "@/mocks/fixtures/people.ts";
import { send } from "@/test/mock-requests.ts";
import { renderApp } from "@/test/render.tsx";

const pagePath = "/admin/fleet-access";

async function selectRecipient(id: string) {
  const user = userEvent.setup();
  await user.selectOptions(
    await screen.findByRole("combobox", { name: "Grant recipient" }),
    id,
  );

  return user;
}

describe("Fleet access", () => {
  it("opens from People and limits All members to Observer", async () => {
    const user = userEvent.setup();
    const { container } = await renderApp("/admin/people");
    const header = await screen.findByRole("banner");
    await user.click(
      within(header).getByRole("link", { name: "Fleet access" }),
    );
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

  it("opens from a person's access drawer with that person selected", async () => {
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
    await expect(
      screen.findByRole("combobox", { name: "Grant recipient" }),
    ).resolves.toHaveValue(people.jonas.id);
  });

  it("does not substitute All members for an unavailable recipient", async () => {
    await renderApp(`${pagePath}?subject=missing`);
    await expect(
      screen.findByRole("combobox", { name: "Grant recipient" }),
    ).resolves.toHaveValue("");
    expect(screen.getByRole("button", { name: "Save grant" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: /Remove/u })).toBeNull();
  });

  it("grants a human optional capabilities and revokes their direct role", async () => {
    await renderApp(pagePath);
    const user = await selectRecipient(people.noor.id);
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Role" }),
      "admiral",
    );
    await user.click(screen.getByRole("checkbox", { name: "Allow pairing" }));
    await user.click(screen.getByRole("button", { name: "Save grant" }));
    await expect(screen.findByText("Grant saved.")).resolves.toBeVisible();
    const grants = screen.getByRole("list", { name: "Current fleet grants" });
    expect(grants).toHaveTextContent("Noor HaddadAdmiral · Pairing");
    await user.click(
      screen.getByRole("button", { name: "Remove the grant for Noor Haddad" }),
    );
    await user.click(screen.getByRole("button", { name: /^Remove$/u }));
    await expect(screen.findByText("Grant revoked.")).resolves.toBeVisible();
    expect(grants).not.toHaveTextContent("Noor Haddad");
    expect(screen.getByText(/also receives Observer access/u)).toBeVisible();
  });

  it("grants OfficerCode independently and clears the choice on downgrade", async () => {
    await renderApp(pagePath);
    const user = await selectRecipient(people.noor.id);
    const role = screen.getByRole("combobox", { name: "Role" });
    await user.selectOptions(role, "admiral");
    const option = { name: "Allow OfficerCode" };
    const code = screen.getByRole("checkbox", option);
    expect(code).not.toBeChecked();
    await user.click(code);
    await user.click(screen.getByRole("button", { name: "Save grant" }));
    await expect(screen.findByText("Grant saved.")).resolves.toBeVisible();
    const grants = screen.getByRole("list", { name: "Current fleet grants" });
    expect(grants).toHaveTextContent("Noor HaddadAdmiral · OfficerCode");
    expect(
      screen.getByRole("checkbox", { name: "Allow pairing" }),
    ).not.toBeChecked();
    await user.selectOptions(role, "observer");

    await user.selectOptions(role, "admiral");
    expect(screen.getByRole("checkbox", option)).not.toBeChecked();
  });

  it("keeps a conflicting draft and lets the administrator apply it to the refreshed roster", async () => {
    await renderApp(pagePath);
    const user = await selectRecipient(people.noor.id);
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
    await expect(
      screen.findByText(/Review the current grants/u),
    ).resolves.toBeVisible();
    expect(role).toHaveValue("admiral");
    expect(
      screen.getByRole("checkbox", { name: "Allow provider management" }),
    ).toBeChecked();
    await user.click(save);
    await expect(screen.findByText("Grant saved.")).resolves.toBeVisible();
  });

  it("lets a fleet administrator drop OfficerCode without a way to restore it themselves", async () => {
    await renderApp(pagePath, { persona: "contributor" });
    const user = await selectRecipient(people.rui.id);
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

  it("keeps a fleet administrator's controls scoped to their fleet", async () => {
    const user = userEvent.setup();
    await renderApp(pagePath, { persona: "contributor" });
    await expect(
      screen.findByRole("heading", { name: "Fleet grants" }),
    ).resolves.toBeVisible();
    const fleet = screen.getByRole("combobox", { name: "Fleet" });
    await user.selectOptions(fleet, trainingFleet.id);
    await expect(screen.findByText("No fleet access")).resolves.toBeVisible();
    expect(screen.getByText("OfficerCode · Unavailable")).toBeVisible();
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
      screen.queryByRole("combobox", { name: "Grant recipient" }),
    ).toBeNull();
  });
});
