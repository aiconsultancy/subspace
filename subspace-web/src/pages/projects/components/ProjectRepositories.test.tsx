import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { projectRepositoriesQuery } from "@/integrations/projects/repositories.ts";
import { initiativeIds } from "@/mocks/fixtures/people.ts";
import { failNext } from "@/mocks/state.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

const path = "/projects/PLAT/repositories";
const catalogue = "/initiatives/" + initiativeIds.platform + "/repositories";
const api = "*/api/v1";
const linked = "example/platform-api";

function failRead(endpoint: string) {
  for (let attempt = 0; attempt < 3; attempt += 1)
    failNext({ method: "GET", path: endpoint, status: 503 });
}

function choices(version: number, names: string[]) {
  return HttpResponse.json({
    project: "PLAT",
    version,
    supportsFleetCheckout: true,
    items: names.map((repository) => ({
      repository,
      url: "https://github.com/" + repository,
      archived: null,
      githubRepositoryId: null,
      fleetCheckoutEnabled: false,
    })),
  });
}

async function editor() {
  const user = userEvent.setup();
  const { services } = await renderApp("/projects/PLAT/settings");

  const panel = await screen.findByRole("region", {
    name: "GitHub repositories",
  });

  const controls = within(panel);

  const save = await controls.findByRole("button", {
    name: "Save repositories",
  });

  return { user, services, panel, controls, save };
}

describe("project repository choices", () => {
  it.each(["viewer", "contributor", "owner"] as const)(
    "shows the %s persona which repositories the project uses, without controls",
    async (persona) => {
      await renderApp("/projects/PLAT/settings", { persona });

      const panel = within(
        await screen.findByRole("region", { name: "GitHub repositories" }),
      );

      await expect(panel.findByText(linked)).resolves.toBeVisible();
      expect(panel.queryByRole("checkbox")).toBeNull();
      expect(panel.queryByRole("button")).toBeNull();
    },
  );

  it("retries an initial catalogue failure and blocks a reverted edit", async () => {
    failRead(catalogue);

    const { user, panel, controls, save } = await editor();

    const retry = await controls.findByRole("button", { name: "Retry" });
    const option = controls.getByRole("checkbox", { name: linked });
    expect(option).toBeDisabled();
    expect(save).toBeDisabled();
    await expect(axe(panel)).resolves.toHaveNoViolations();
    await user.click(retry);
    await waitFor(() => expect(option).toBeEnabled());
    await user.click(option);
    expect(save).toBeEnabled();
    await user.click(option);
    expect(save).toBeDisabled();
  });

  it("keeps a draft during read failures and checks the version on retry", async () => {
    const { user, services, controls, save } = await editor();
    const option = controls.getByRole("checkbox", { name: linked });
    await waitFor(() => expect(option).toBeEnabled());
    await user.click(option);

    const failRefresh = async () => {
      failRead(path);
      await act(async () =>
        services.queryClient.invalidateQueries({
          queryKey: projectRepositoriesQuery(services.api, "PLAT").queryKey,
        }),
      );
      const retry = await controls.findByRole("button", { name: "Retry" });
      expect(save).toBeDisabled();
      expect(option).not.toBeChecked();

      return retry;
    };

    await user.click(await failRefresh());
    await waitFor(() => expect(save).toBeEnabled());
    expect(option).not.toBeChecked();

    const retry = await failRefresh();
    server.use(http.get(api + path, () => choices(123, [linked])));
    await user.click(retry);

    const discard = await controls.findByRole("button", {
      name: "Discard draft and load current selection",
    });

    expect(option).not.toBeChecked();
    expect(save).toBeDisabled();
    await user.click(discard);
    expect(option).toBeChecked();
    expect(save).toBeDisabled();
  });

  it("allows 50 links and blocks a 51st until a choice is cleared", async () => {
    const initial = Array.from(
      { length: 49 },
      (_, index) => "example/repo-" + String(index),
    );

    server.use(
      http.get(api + path, () => choices(1, initial)),
      http.get(api + catalogue, () =>
        HttpResponse.json({
          version: 1,
          items: [linked, "example/extra"].map((repository) => ({
            repository,
            fleetCheckoutEnabled: false,
          })),
        }),
      ),
    );
    const { user, controls, save } = await editor();
    const last = await controls.findByRole("checkbox", { name: linked });

    const extra = await controls.findByRole("checkbox", {
      name: "example/extra",
    });

    await waitFor(() => expect(last).toBeEnabled());
    await user.click(last);
    expect(save).toBeEnabled();
    expect(extra).toBeDisabled();
    expect(controls.getByText(/up to 50 repositories/u)).toBeVisible();
    await user.click(last);
    expect(extra).toBeEnabled();
    expect(save).toBeDisabled();
  });
});
