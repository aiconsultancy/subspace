import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { initiativeKeys } from "@/integrations/initiatives/keys.ts";
import { initiativeIds } from "@/mocks/fixtures/people.ts";
import {
  applyMockInitiativeEdit,
  mockInitiativeDetail,
} from "@/mocks/handlers/admin.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

const platform = initiativeIds.platform;
const path = `/projects?initiative=${platform}`;
const endpoint = `*/api/v1/initiatives/${platform}`;

async function openSettings(user: ReturnType<typeof userEvent.setup>) {
  await user.click(
    await screen.findByRole("button", { name: "Initiative settings" }),
  );
}

describe("initiative settings", () => {
  it("loads current channels from detail and writes only channel text and its version", async () => {
    const user = userEvent.setup();
    const detail = mockInitiativeDetail(platform);
    const requests: unknown[] = [];
    server.use(
      http.get(
        endpoint,
        () => HttpResponse.json({ ...detail, channels: "#detail-channel" }),
        { once: true },
      ),
      http.patch(`${endpoint}/channel-configuration`, async ({ request }) => {
        requests.push(await request.clone().json());
      }),
    );
    const { container } = await renderApp(path);
    await openSettings(user);
    const field = screen.getByRole("textbox", { name: "Channels" });
    expect(field).toHaveValue("#detail-channel");
    await expect(axe(container)).resolves.toHaveNoViolations();

    await user.clear(field);
    await user.type(field, "#new-channel");
    await user.click(screen.getByRole("button", { name: "Save channels" }));

    await waitFor(() => {
      expect(requests).toStrictEqual([
        { channels: "#new-channel", version: detail?.version },
      ]);
    });
    await screen.findByText("Saved.");
  });

  it("retains the channel draft after a stale write and requires confirmation against the latest version", async () => {
    const user = userEvent.setup();
    await renderApp(path);
    await openSettings(user);
    const field = screen.getByRole("textbox", { name: "Channels" });
    const save = screen.getByRole("button", { name: "Save channels" });
    await user.clear(field);
    await user.type(field, "#draft");
    applyMockInitiativeEdit(platform, { channels: "#other-editor" });
    await user.click(save);

    await expect(screen.findByText("#other-editor")).resolves.toBeVisible();
    expect(field).toHaveValue("#draft");
    expect(save).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Keep my edits" }));
    await user.click(save);
    await screen.findByText("Saved.");
    expect(mockInitiativeDetail(platform)?.channels).toBe("#draft");
  });

  it("prevents selecting self or a child and saves a valid hierarchy change", async () => {
    const user = userEvent.setup();
    await renderApp(path);
    await openSettings(user);
    const parent = screen.getByRole("combobox", { name: "Parent initiative" });
    await waitFor(() => expect(parent).toBeEnabled());
    expect(
      within(parent)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toStrictEqual(["Top level", "Mobile client", "Research"]);

    await user.selectOptions(parent, initiativeIds.mobile);
    await user.click(screen.getByRole("button", { name: "Save details" }));

    const crumbs = await screen.findByRole("navigation", {
      name: "Breadcrumb",
    });

    expect(
      within(crumbs).getByRole("link", { name: "Mobile client" }),
    ).toBeVisible();
  });

  it("keeps scoped contributors on the read-only view", async () => {
    await renderApp(path, { persona: "contributor" });
    await screen.findByRole("heading", { name: "Platform launch", level: 1 });
    expect(
      screen.queryByRole("button", { name: "Initiative settings" }),
    ).toBeNull();
  });

  it("withdraws the settings after the initiative becomes unavailable", async () => {
    const user = userEvent.setup();
    const { services } = await renderApp(path);
    await openSettings(user);
    server.use(
      http.get(endpoint, () => new HttpResponse(null, { status: 404 })),
    );
    await act(async () =>
      services.queryClient.invalidateQueries({
        queryKey: initiativeKeys.detail(platform),
      }),
    );

    await expect(
      screen.findByRole("heading", { name: "Initiative not found" }),
    ).resolves.toBeVisible();
    expect(screen.queryByRole("textbox", { name: "Channels" })).toBeNull();
  });

  it("lets an organisation-mode owner archive and restore their initiative", async () => {
    const user = userEvent.setup();
    await renderApp(`/projects?initiative=${initiativeIds.mobile}`, {
      persona: "owner",
      api: "organisation",
    });
    await openSettings(user);
    expect(screen.queryByRole("textbox", { name: "Channels" })).toBeNull();
    expect(
      screen.queryByRole("link", { name: "Fleets and repositories" }),
    ).toBeNull();

    await user.click(
      screen.getByRole("button", { name: "Archive initiative" }),
    );
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Archive initiative",
      }),
    );
    await screen.findByText("Archived branch", { exact: true });

    await user.click(
      screen.getByRole("button", { name: "Restore initiative" }),
    );
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Restore initiative",
      }),
    );
    await expect(
      screen.findByRole("textbox", { name: "Initiative name" }),
    ).resolves.toBeVisible();
  });

  it("keeps a scoped owner on the read-only view", async () => {
    await renderApp(`/projects?initiative=${initiativeIds.mobile}`, {
      persona: "owner",
    });
    await screen.findByRole("heading", { name: "Mobile client", level: 1 });
    expect(
      screen.queryByRole("button", { name: "Initiative settings" }),
    ).toBeNull();
  });
});
