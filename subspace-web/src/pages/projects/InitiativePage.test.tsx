import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it, onTestFinished } from "vitest";

import { initiativeKeys } from "@/integrations/initiatives/keys.ts";
import { initiativeIds, people } from "@/mocks/fixtures/people.ts";
import { renderLive } from "@/test/live-transport.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

const platform = `/projects?initiative=${initiativeIds.platform}`;
const portal = `/projects?initiative=${initiativeIds.payments}`;

function failWith(status: number) {
  return () => HttpResponse.json({ detail: "Failed." }, { status });
}

/** The repository's row, around its Remove button. */
function rowOf(remove: HTMLElement) {
  const row = remove.closest("li");

  if (!row) throw new Error("The button is not in a row.");

  return within(row);
}

describe("an initiative's page", () => {
  it("opens repository settings when the project directory fails", async () => {
    server.use(http.get("*/api/v1/projects", failWith(503)));
    await renderApp(
      `/initiatives/${initiativeIds.platform}#initiative-settings`,
    );

    await expect(
      screen.findByRole("heading", { level: 1, name: "Platform launch" }),
    ).resolves.toBeVisible();
    await expect(
      screen.findByRole("heading", { name: "This project list did not load" }),
    ).resolves.toBeVisible();
    await expect(
      screen.findByRole("button", { name: "Remove marsh/tracker" }),
    ).resolves.toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Retry project links" }),
    ).toBeVisible();

    const children = await screen.findByRole("region", {
      name: "Sub-initiatives",
    });

    expect(
      within(children).getByRole("link", { name: "Payments" }),
    ).toHaveAttribute("href", `/initiatives/${initiativeIds.payments}`);
  });

  it("restores unsaved settings after an initiative created elsewhere triggers an access recheck", async () => {
    const user = userEvent.setup();
    const path = `/initiatives/${initiativeIds.platform}`;
    const { live, services } = await renderLive(path);
    const finishRecheck = Promise.withResolvers<void>();
    onTestFinished(() => finishRecheck.resolve());

    await user.click(
      await screen.findByRole("button", { name: "Initiative settings" }),
    );
    await user.type(
      await screen.findByRole("textbox", { name: "Description" }),
      " Keep this edit.",
    );

    const description = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Description",
    }).value;

    await user.click(screen.getByRole("button", { name: "Add stakeholder" }));
    const stakeholder = screen.getByRole("form", { name: "Add stakeholder" });
    await user.type(
      within(stakeholder).getByRole("textbox", { name: "Name" }),
      "New stakeholder",
    );

    // Wait for the project stream. The initial access-only stream can
    // still report live after it has been aborted for the handover.
    await waitFor(() => expect(live.watched()).toContain("PLAT"));

    const saved = await services.api.client.POST("/api/v1/initiatives", {
      body: {
        name: "A new initiative",
        ownerId: people.ada.id,
        parentId: null,
      },
    });

    expect(saved.response.status).toBe(201);
    server.use(
      http.get(`*/api/v1${path}`, async () => {
        await finishRecheck.promise;
      }),
    );

    act(() => live.accessChanged());
    await screen.findByText("Loading initiative");
    expect(screen.queryByRole("textbox", { name: "Description" })).toBeNull();
    finishRecheck.resolve();

    await expect(
      screen.findByRole("textbox", { name: "Description" }),
    ).resolves.toHaveValue(description);
    expect(
      within(screen.getByRole("form", { name: "Add stakeholder" })).getByRole(
        "textbox",
        { name: "Name" },
      ),
    ).toHaveValue("New stakeholder");
    expect(screen.getByRole("button", { name: "Save details" })).toBeEnabled();
  });

  it("keeps a stakeholder save pending through an access recheck and closes the form on success", async () => {
    const user = userEvent.setup();
    const path = `/initiatives/${initiativeIds.platform}`;
    const { live } = await renderLive(`${path}#initiative-settings`);
    const posted = Promise.withResolvers<void>();
    const finishPost = Promise.withResolvers<void>();
    const finishRecheck = Promise.withResolvers<void>();
    let posts = 0;

    onTestFinished(() => {
      finishPost.resolve();
      finishRecheck.resolve();
    });

    const formName = { name: "Add stakeholder" };
    const saveName = { name: "Save stakeholder" };
    await user.click(await screen.findByRole("button", formName));
    const form = within(screen.getByRole("form", formName));
    await user.type(form.getByRole("textbox", { name: "Name" }), "Alex Vale");
    await user.type(form.getByRole("textbox", { name: "Role" }), "Design lead");
    await user.type(
      form.getByRole("textbox", { name: "Slack handle" }),
      "@alex",
    );
    // Wait for the project stream. The initial access-only stream can
    // still report live after it has been aborted for the handover.
    await waitFor(() => expect(live.watched()).toContain("PLAT"));

    server.use(
      http.post(`*/api/v1${path}/stakeholders`, async () => {
        posts += 1;
        posted.resolve();
        await finishPost.promise;
      }),
      http.get(`*/api/v1${path}`, async () => {
        await finishRecheck.promise;
      }),
    );

    await user.click(form.getByRole("button", saveName));
    await posted.promise;
    act(() => live.accessChanged());
    await screen.findByText("Loading initiative");
    expect(screen.queryByRole("form", formName)).toBeNull();
    finishRecheck.resolve();

    const restored = within(await screen.findByRole("form", formName));
    const save = restored.getByRole("button", saveName);
    expect(save).toBeDisabled();
    await user.click(save);
    finishPost.resolve();

    await screen.findByRole("button", { name: "Edit Alex Vale" });
    await waitFor(() =>
      expect(screen.queryByRole("form", formName)).toBeNull(),
    );
    expect(posts).toBe(1);
  });

  it("sets the overview tab title on a cold load and after a rename", async () => {
    const user = userEvent.setup();
    await renderApp(
      `/initiatives/${initiativeIds.platform}#initiative-settings`,
    );

    await waitFor(() =>
      expect(document.title).toBe("Platform launch · Subspace"),
    );

    const name = await screen.findByRole("textbox", {
      name: "Initiative name",
    });

    await user.clear(name);
    await user.type(name, "Platform improvements");
    await user.click(screen.getByRole("button", { name: "Save details" }));
    await waitFor(() =>
      expect(document.title).toBe("Platform improvements · Subspace"),
    );
  });

  it("shows links to archived projects and protects their repositories", async () => {
    server.use(
      http.get("*/api/v1/projects/LEG/repositories", () =>
        HttpResponse.json({
          project: "LEG",
          version: 1,
          items: [{ repository: "marsh/tracker" }],
        }),
      ),
    );
    await renderApp(
      `/initiatives/${initiativeIds.platform}#initiative-settings`,
    );

    const list = await screen.findByRole("list", {
      name: "Initiative repositories",
    });

    await expect(
      within(list).findByRole("link", { name: "Legacy importer" }),
    ).resolves.toHaveAttribute("href", "/projects/LEG/settings#repositories");

    const remove = within(list).getByRole("button", {
      name: "Remove marsh/tracker",
    });

    expect(
      rowOf(remove).getByRole("list", { name: "Linked projects" }),
    ).toHaveTextContent("Legacy importer (archived)");
    expect(remove).toBeDisabled();
  });

  it("protects the repository during a failed check and shows the linked project on retry", async () => {
    const user = userEvent.setup();
    server.use(http.get("*/api/v1/projects/PLAT/repositories", failWith(503)));
    await renderApp(
      `/initiatives/${initiativeIds.platform}#initiative-settings`,
    );

    const retry = await screen.findByRole("button", {
      name: "Retry project links",
    });

    const remove = screen.getByRole("button", {
      name: "Remove marsh/tracker",
    });

    expect(remove).toBeDisabled();
    server.resetHandlers();
    await user.click(retry);
    await expect(
      within(
        await screen.findByRole("list", { name: "Initiative repositories" }),
      ).findByRole("link", { name: "Platform API" }),
    ).resolves.toBeVisible();
    expect(retry).not.toBeInTheDocument();
    expect(remove).toBeDisabled();
    expect(
      rowOf(remove).getByText("Unlink from projects to remove"),
    ).toBeVisible();
  });

  it("explains why a confirmation expired when the catalogue changed", async () => {
    const user = userEvent.setup();
    let version = 1;

    server.use(
      http.get("*/api/v1/initiatives/:id/repositories", () =>
        HttpResponse.json({
          version,
          items: [{ repository: "example/tools", fleetCheckoutEnabled: false }],
        }),
      ),
    );

    const { services } = await renderApp(
      `/initiatives/${initiativeIds.platform}#initiative-settings`,
    );

    const remove = await screen.findByRole("button", {
      name: "Remove example/tools",
    });

    await waitFor(() => expect(remove).toBeEnabled());
    await user.click(remove);
    const confirm = screen.getByRole("button", { name: "Remove repository" });
    version += 1;
    await act(async () =>
      services.queryClient.invalidateQueries({ queryKey: initiativeKeys.all }),
    );
    await waitFor(() =>
      expect(confirm).toHaveAttribute("aria-disabled", "true"),
    );
    await user.click(confirm);
    expect(screen.getByRole("alertdialog")).toHaveTextContent(
      "Close and review the list.",
    );
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(remove).toBeEnabled();
  });

  it("allows removal from the catalogue once the project releases the repository", async () => {
    const user = userEvent.setup();
    const access = `/initiatives/${initiativeIds.platform}#initiative-settings`;
    const { router } = await renderApp(access);

    // The link beside the repository leads to where the project releases it.
    await user.click(
      await within(
        await screen.findByRole("list", { name: "Initiative repositories" }),
      ).findByRole("link", { name: "Platform API" }),
    );

    const option = await screen.findByRole("checkbox", {
      name: "marsh/tracker",
    });

    await waitFor(() => expect(option).toBeChecked());
    await user.click(option);
    const save = screen.getByRole("button", { name: "Save repositories" });
    await user.click(save);
    await waitFor(() => expect(save).toBeDisabled());

    expect(router.state.location.hash).toBe("repositories");
    await act(async () => router.navigate({ to: access }));

    const remove = await screen.findByRole("button", {
      name: "Remove marsh/tracker",
    });

    await waitFor(() => expect(remove).toBeEnabled());
    await user.click(remove);
    await user.click(screen.getByRole("button", { name: "Remove repository" }));
    await waitFor(() => expect(remove).not.toBeInTheDocument());
  });

  it("keeps settings open while the parent choices wait for a hierarchy retry", async () => {
    const user = userEvent.setup();
    server.use(http.get("*/api/v1/initiatives", failWith(503)));
    server.use(http.get("*/api/v1/projects", failWith(503)));
    await renderApp(platform);

    await user.click(
      await screen.findByRole("button", { name: "Initiative settings" }),
    );

    const parent = await screen.findByRole("combobox", {
      name: "Parent initiative",
    });

    expect(parent).toBeDisabled();

    const retry = await screen.findByRole("button", {
      name: "Retry parent choices",
    });

    server.use(
      http.get("*/api/v1/initiatives", () =>
        HttpResponse.json({ items: [], nextCursor: null }),
      ),
    );
    await user.click(retry);
    await waitFor(() => expect(parent).toBeEnabled());
    expect(
      screen.getByRole("heading", { name: "This project list did not load" }),
    ).toBeVisible();
  });

  it("lists the initiative's projects and sets the tab title", async () => {
    const { container } = await renderApp(platform);

    await expect(
      screen.findByRole("link", { name: "Platform API" }),
    ).resolves.toBeVisible();
    expect(
      screen.getByRole("heading", { level: 1, name: "Platform launch" }),
    ).toBeVisible();
    expect(screen.queryByRole("link", { name: "Mobile app" })).toBeNull();
    await waitFor(() => {
      expect(document.title).toBe("Platform launch · Subspace");
    });
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("lists its sub-initiatives with their project counts", async () => {
    await renderApp(platform);

    const section = await screen.findByRole("region", {
      name: "Sub-initiatives",
    });

    expect(
      within(section).getByRole("link", {
        name: "Payments · no projects yet",
      }),
    ).toHaveAttribute("href", `/initiatives/${initiativeIds.payments}`);
  });

  it("shows a sub-initiative's trail and empty project list", async () => {
    await renderApp(portal);

    const trail = await screen.findByRole("navigation", { name: "Breadcrumb" });

    expect(
      within(trail).getByRole("link", { name: "Platform launch" }),
    ).toBeVisible();
    expect(within(trail).getByText("Payments")).toHaveAttribute(
      "aria-current",
      "page",
    );
    await expect(
      screen.findByRole("heading", { name: "No projects yet" }),
    ).resolves.toBeVisible();
  });

  it("tells a member their role and where it comes from", async () => {
    await renderApp(portal, { persona: "contributor" });

    await expect(
      screen.findByText(/^Your role here:/u),
    ).resolves.toHaveTextContent(
      "Your role here: Contributor, from Platform launch.",
    );
  });

  it("says when the initiative is not found", async () => {
    await renderApp(`/projects?initiative=${initiativeIds.mobile}`, {
      persona: "viewer",
    });

    await expect(
      screen.findByRole("heading", { name: "Initiative not found" }),
    ).resolves.toBeVisible();
  });
});

describe("an initiative's daily updates", () => {
  it("shows the newest ten, the newest open, and pages back", async () => {
    const user = userEvent.setup();

    await renderApp(platform);

    const updates = await screen.findByRole("list", { name: "Updates" });

    // One dated heading per update; the bodies hold lists of their own.
    await waitFor(() => {
      expect(
        within(updates).getAllByRole("heading", { level: 3 }),
      ).toHaveLength(10);
    });
    expect(
      within(updates).getByRole("heading", {
        level: 3,
        name: "Thursday 3 December 2026",
      }),
    ).toBeVisible();

    await user.click(
      screen.getByRole("button", { name: "Show older updates" }),
    );

    await waitFor(() => {
      expect(
        within(updates).getAllByRole("heading", { level: 3 }),
      ).toHaveLength(13);
    });
    expect(
      screen.queryByRole("button", { name: "Show older updates" }),
    ).toBeNull();
  });

  it("says when the updates did not load", async () => {
    server.use(
      http.get("*/api/v1/initiatives/:id/daily-updates", failWith(500)),
    );
    await renderApp(platform);

    const section = await screen.findByRole("region", { name: "Updates" });

    await expect(within(section).findByRole("alert")).resolves.toBeVisible();
  });

  it("says when there are no updates yet", async () => {
    await renderApp(portal);

    await expect(
      screen.findByRole("heading", { name: "No updates yet" }),
    ).resolves.toBeVisible();
  });
});
