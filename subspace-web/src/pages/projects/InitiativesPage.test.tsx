import { axe } from "jest-axe";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { assert, describe, expect, it, onTestFinished } from "vitest";

import { initiativeKeys } from "@/integrations/initiatives/keys.ts";
import { initiativeIds } from "@/mocks/fixtures/people.ts";
import { renderLive } from "@/test/live-transport.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

describe("Initiatives", () => {
  it("creates a child and opens its overview without granting a membership", async () => {
    const user = userEvent.setup();
    const { router, container } = await renderApp("/initiatives");

    const actions = await screen.findAllByRole("link", {
      name: "New initiative",
    });

    const action = actions.at(-1);

    assert.isDefined(action);

    await user.click(action);

    await user.type(
      await screen.findByLabelText("Initiative name"),
      "New product",
    );
    const parent = screen.getByLabelText("Parent initiative");
    await user.selectOptions(parent, initiativeIds.platform);
    await expect(axe(container)).resolves.toHaveNoViolations();
    await user.click(screen.getByRole("button", { name: "Create initiative" }));
    await expect(
      screen.findByRole("heading", { name: "New product" }),
    ).resolves.toBeVisible();
    expect(router.state.location.pathname).toMatch(/^\/initiatives\//u);
    await user.click(screen.getByRole("link", { name: "Manage initiatives" }));
    await expect(
      screen.findByRole("link", { name: /^New product/u }),
    ).resolves.toBeVisible();
  });

  it("keeps a viewer on the readable directory even with a creation link", async () => {
    await renderApp("/initiatives?create=true", { persona: "viewer" });
    await screen.findByRole("heading", { name: "Initiatives" });
    expect(screen.queryByLabelText("Initiative name")).toBeNull();
    expect(screen.queryByRole("link", { name: "New initiative" })).toBeNull();
  });

  it("keeps the draft and opens the saved initiative when directory refreshes fail", async () => {
    const user = userEvent.setup();
    const { services } = await renderApp("/initiatives?create=true");

    const name = await screen.findByRole("textbox", {
      name: "Initiative name",
    });

    const parent = screen.getByRole("combobox", { name: "Parent initiative" });

    await user.type(name, "Workspace improvements");
    await waitFor(() => expect(parent).toBeEnabled());
    await user.selectOptions(parent, initiativeIds.platform);
    server.use(
      http.get("*/api/v1/initiatives", () =>
        HttpResponse.json({}, { status: 503 }),
      ),
    );
    await act(async () =>
      services.queryClient.invalidateQueries({ queryKey: initiativeKeys.all }),
    );

    await expect(
      screen.findByText(/Showing what was last read/u),
    ).resolves.toBeVisible();
    expect(name).toHaveValue("Workspace improvements");
    expect(parent).toHaveValue(initiativeIds.platform);
    await user.click(screen.getByRole("button", { name: "Create initiative" }));
    await expect(
      screen.findByRole("heading", { name: "Workspace improvements" }),
    ).resolves.toBeVisible();
  });

  it("opens a saved initiative even when live access resets the directory before the response", async () => {
    const user = userEvent.setup();
    const { live, services } = await renderLive("/initiatives?create=true");

    const name = await screen.findByRole("textbox", {
      name: "Initiative name",
    });

    const submit = screen.getByRole("button", { name: "Create initiative" });
    const posted = Promise.withResolvers<void>();
    const finishPost = Promise.withResolvers<void>();
    const finishDirectory = Promise.withResolvers<void>();

    onTestFinished(() => {
      finishPost.resolve();
      finishDirectory.resolve();
    });

    await user.type(name, "Live access follow-up");
    await waitFor(() => expect(submit).toBeEnabled());
    await waitFor(() => expect(services.live.getStatus()).toBe("live"));
    server.use(
      http.post("*/api/v1/initiatives", async () => {
        posted.resolve();
        await finishPost.promise;
      }),
      http.get("*/api/v1/initiatives", async () => {
        await finishDirectory.promise;
      }),
    );

    await user.click(submit);
    await posted.promise;
    act(() => live.accessChanged());
    await screen.findByText("Loading initiatives");
    expect(name).toHaveValue("Live access follow-up");
    expect(screen.getByRole("button", { name: "Creating…" })).toBeDisabled();
    finishPost.resolve();
    finishDirectory.resolve();

    await expect(
      screen.findByRole("heading", { name: "Live access follow-up" }),
    ).resolves.toBeVisible();
  });

  it.each([
    ["accessContract", 0],
    ["organisation", 1],
  ] as const)(
    "offers the eligible owners in %s mode",
    async (api, agentCount) => {
      await renderApp("/initiatives?create=true", { api });

      const owner = within(
        await screen.findByRole("combobox", { name: "Owner" }),
      );

      await expect(
        owner.findByRole("option", { name: "Ada Kim" }),
      ).resolves.toBeVisible();
      expect(owner.queryAllByRole("option", { name: "Perseus" })).toHaveLength(
        agentCount,
      );
    },
  );
});
