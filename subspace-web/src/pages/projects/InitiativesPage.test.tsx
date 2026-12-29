import { axe } from "jest-axe";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { assert, describe, expect, it, onTestFinished } from "vitest";

import { initiativeKeys } from "@/integrations/initiatives/keys.ts";
import { initiativeIds, people } from "@/mocks/fixtures/people.ts";
import { renderLive } from "@/test/live-transport.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

describe("Initiatives", () => {
  it("returns keyboard focus to New initiative after Cancel", async () => {
    const user = userEvent.setup();
    await renderApp("/initiatives?create=true");
    const cancel = await screen.findByRole("link", { name: "Cancel" });
    cancel.focus();
    await user.keyboard("{Enter}");
    await waitFor(() => {
      expect(document.activeElement).toHaveAccessibleName("New initiative");
    });
    expect(screen.queryByLabelText("Initiative name")).toBeNull();
  });

  it("creates a child and opens its overview without granting a membership", async () => {
    const user = userEvent.setup();
    const { router, container } = await renderApp("/initiatives");

    const actions = await screen.findAllByRole("link", {
      name: "New initiative",
    });

    const action = actions.at(-1);

    assert.isDefined(action);

    action.focus();
    await user.keyboard("{Enter}");
    await expect(
      screen.findByLabelText("Initiative name"),
    ).resolves.toHaveFocus();
    await user.keyboard("New product");
    const parent = screen.getByLabelText("Parent initiative");
    await within(parent).findByRole("option", { name: "Platform launch" });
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

  it("opens a saved initiative and waits for its directory entry in Access after a failed refresh", async () => {
    const user = userEvent.setup();
    const { services } = await renderApp("/initiatives?create=true");

    const name = await screen.findByRole("textbox", {
      name: "Initiative name",
    });

    const parent = screen.getByRole("combobox", { name: "Parent initiative" });

    await user.type(name, "Workspace improvements");
    await within(parent).findByRole("option", { name: "Platform launch" });
    await user.selectOptions(parent, initiativeIds.platform);
    server.use(
      http.get("*/api/v1/initiatives", () =>
        HttpResponse.json({}, { status: 503 }),
      ),
    );
    await act(async () =>
      services.queryClient.invalidateQueries({ queryKey: initiativeKeys.all }),
    );

    await screen.findByText(/Showing what was last read/u);
    expect(name).toHaveValue("Workspace improvements");
    expect(parent).toHaveValue(initiativeIds.platform);
    await user.click(screen.getByRole("button", { name: "Create initiative" }));
    await expect(
      screen.findByRole("heading", { name: "Workspace improvements" }),
    ).resolves.toBeVisible();

    await user.click(
      screen.getByRole("button", { name: "Initiative settings" }),
    );
    await user.click(screen.getByRole("link", { name: "Manage access" }));
    await screen.findByRole("heading", {
      name: /initiative list did not load/u,
    });
    expect(
      within(screen.getByRole("list", { name: "Initiatives" })).getByRole(
        "button",
        { name: /^Platform launch/u },
      ),
    ).toHaveAttribute("aria-pressed", "false");

    const refresh = screen.getByRole("button", { name: "Try again" });
    server.resetHandlers();
    await user.click(refresh);
    await expect(
      screen.findByRole("region", { name: "Workspace improvements" }),
    ).resolves.toBeVisible();
  });

  it("loads a shared Access link while the cached directory is missing the initiative", async () => {
    const { router, services } = await renderApp("/initiatives");
    await screen.findByRole("link", { name: /^Platform launch/u });

    const saved = await services.api.client.POST("/api/v1/initiatives", {
      body: {
        name: "Workspace improvements",
        ownerId: people.ada.id,
        parentId: null,
      },
    });

    assert.isDefined(saved.data);
    const id = saved.data.id;
    const finishDirectory = Promise.withResolvers<void>();
    onTestFinished(() => finishDirectory.resolve());
    server.use(
      http.get("*/api/v1/initiatives", async () => {
        await finishDirectory.promise;
      }),
    );

    await act(async () =>
      router.navigate({ to: "/admin/access", search: { initiative: id } }),
    );
    await screen.findByText("Loading initiative access");
    expect(
      screen.queryByRole("heading", { name: "Initiative unavailable" }),
    ).toBeNull();
    expect(
      within(screen.getByRole("list", { name: "Initiatives" })).getByRole(
        "button",
        { name: /^Platform launch/u },
      ),
    ).toBeVisible();
    finishDirectory.resolve();
    await expect(
      screen.findByRole("region", { name: "Workspace improvements" }),
    ).resolves.toBeVisible();
  });

  it("creates a parentless initiative when the directory fails its first load", async () => {
    const user = userEvent.setup();
    const posts: unknown[] = [];
    server.use(
      http.get("*/api/v1/initiatives", () =>
        HttpResponse.json({}, { status: 503 }),
      ),
      http.post("*/api/v1/initiatives", async ({ request }) => {
        posts.push(await request.clone().json());
      }),
    );
    await renderApp("/initiatives?create=true");

    await screen.findByRole("button", { name: "Try again" });
    const parent = screen.getByRole("combobox", { name: "Parent initiative" });
    expect(parent).toBeEnabled();
    expect(parent).toHaveDisplayValue("No parent");
    await user.type(
      screen.getByRole("textbox", { name: "Initiative name" }),
      "Workspace improvements",
    );
    const submit = screen.getByRole("button", { name: "Create initiative" });
    await waitFor(() => expect(submit).toBeEnabled());
    await user.click(submit);
    await screen.findByRole("heading", { name: "Workspace improvements" });
    expect(posts).toStrictEqual([
      {
        name: "Workspace improvements",
        ownerId: people.ada.id,
        parentId: null,
      },
    ]);
  });

  it("shows initiatives created elsewhere after the live stream reconnects", async () => {
    const { live, services } = await renderLive("/initiatives");
    await screen.findByRole("link", { name: /^Platform launch/u });
    await waitFor(() => expect(services.live.getStatus()).toBe("live"));

    const added = { name: /^Workspace improvements/u };

    const saved = await services.api.client.POST("/api/v1/initiatives", {
      body: {
        name: "Workspace improvements",
        ownerId: people.ada.id,
        parentId: null,
      },
    });

    expect(saved.response.status).toBe(201);
    expect(screen.queryByRole("link", added)).toBeNull();
    act(() => live.reconnect());
    await expect(screen.findByRole("link", added)).resolves.toBeVisible();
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

    await expect(
      screen.findByRole("heading", { name: "Live access follow-up" }),
    ).resolves.toBeVisible();
    finishDirectory.resolve();
  });

  it("explains when a refreshed parent or owner choice is no longer available", async () => {
    const user = userEvent.setup();
    const { services } = await renderApp("/initiatives?create=true");

    const name = await screen.findByRole("textbox", {
      name: "Initiative name",
    });

    const owner = screen.getByRole("combobox", { name: "Owner" });
    const parent = screen.getByRole("combobox", { name: "Parent initiative" });
    const submit = screen.getByRole("button", { name: "Create initiative" });

    await user.type(name, "Workspace improvements");
    await waitFor(() => expect(submit).toBeEnabled());
    await within(parent).findByRole("option", { name: "Platform launch" });
    await user.selectOptions(owner, people.rui.id);
    await user.selectOptions(parent, initiativeIds.platform);
    server.use(
      http.get("*/api/v1/initiatives", () =>
        HttpResponse.json({ items: [], nextCursor: null }),
      ),
      http.get("*/api/v1/users", () =>
        HttpResponse.json({ items: [people.ada], nextCursor: null }),
      ),
    );
    await act(async () => services.queryClient.invalidateQueries());

    expect(name).toHaveValue("Workspace improvements");
    await waitFor(() => {
      expect(parent).toHaveDisplayValue("Unavailable parent");
      expect(owner).toHaveDisplayValue("Unavailable owner");
    });
    expect(parent).toHaveAccessibleDescription(/Choose another parent/u);
    expect(owner).toHaveAccessibleDescription(/Choose another owner/u);
    expect(submit).toBeDisabled();
    await user.selectOptions(parent, "");
    await user.selectOptions(owner, people.ada.id);
    expect(submit).toBeEnabled();
  });

  it("keeps loaded owner choices and submission available after a failed refresh", async () => {
    const user = userEvent.setup();
    const { services } = await renderApp("/initiatives?create=true");

    const name = await screen.findByRole("textbox", {
      name: "Initiative name",
    });

    const owner = screen.getByRole("combobox", { name: "Owner" });
    const submit = screen.getByRole("button", { name: "Create initiative" });

    await user.type(name, "Workspace improvements");
    await waitFor(() => expect(submit).toBeEnabled());
    await user.selectOptions(owner, people.rui.id);
    server.use(
      http.get("*/api/v1/users", () => HttpResponse.json({}, { status: 503 })),
    );
    await act(async () => services.queryClient.invalidateQueries());

    await expect(
      screen.findByText(/Showing what was last read/u),
    ).resolves.toBeVisible();
    expect(owner).toHaveValue(people.rui.id);
    expect(submit).toBeEnabled();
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
