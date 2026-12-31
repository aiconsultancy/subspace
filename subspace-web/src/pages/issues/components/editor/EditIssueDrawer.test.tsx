import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { http, HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import { editIssue, fetchIssue } from "@/integrations/issues/api.ts";
import { failNext } from "@/mocks/state.ts";
import { addArchivedLabel, headerEdit } from "@/test/issues.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

async function openEdit(key = "PLAT-31") {
  const user = userEvent.setup();
  const rendered = await renderApp(`/issues/${key}`);

  await screen.findByText("Add a comment");
  await user.click(headerEdit());

  const drawer = await screen.findByRole("dialog", { name: /^Edit/u });

  return { user, drawer, ...rendered };
}

describe("the Edit drawer", () => {
  it("opens prefilled, on the title", async () => {
    const { drawer } = await openEdit();

    const title = within(drawer).getByRole("textbox", { name: "Title" });

    expect(title).toHaveFocus();
    expect(title).toHaveValue(
      "Stream issue changes to the web app over server-sent events",
    );
    expect(
      within(drawer).queryByRole("combobox", { name: "Project" }),
    ).not.toBeInTheDocument();
    await waitFor(() => {
      expect(
        within(drawer).getByRole("combobox", { name: "Tracker" }),
      ).toHaveDisplayValue("PLAT-1 · Live updates for the web app");
    });
    await expect(axe(drawer)).resolves.toHaveNoViolations();
  });

  it("is Edit tracker for a tracker, without Tracker or State", async () => {
    const user = userEvent.setup();

    await renderApp("/issues/PLAT-1");
    await screen.findByText("Live updates for the web app");
    await user.click(headerEdit());

    const drawer = await screen.findByRole("dialog", { name: "Edit tracker" });

    expect(
      within(drawer).queryByRole("combobox", { name: "State" }),
    ).not.toBeInTheDocument();
  });

  it("saves the changed title and closes", async () => {
    const { user, drawer } = await openEdit();
    const title = within(drawer).getByRole("textbox", { name: "Title" });

    await user.clear(title);
    await user.click(title);
    await user.paste("Stream issue changes");
    await user.click(
      within(drawer).getByRole("button", { name: "Save changes" }),
    );

    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
    await expect(
      screen.findByRole("heading", { level: 2, name: "Stream issue changes" }),
    ).resolves.toBeInTheDocument();
    expect(headerEdit()).toHaveFocus();
  });

  it("closes after one send when only the answer to a save was lost", async () => {
    const { user, drawer } = await openEdit();

    let sent = 0;

    server.use(
      http.patch("*/api/v1/issues/PLAT-31", () => {
        sent += 1;

        return HttpResponse.json(
          {
            type: "urn:subspace:problem:saved-not-read",
            status: 500,
            detail: "PLAT-31 was saved.",
            savedIssue: "PLAT-31",
          },
          { status: 500 },
        );
      }),
    );
    await user.click(within(drawer).getByRole("textbox", { name: "Title" }));
    await user.paste(" now");
    await user.click(
      within(drawer).getByRole("button", { name: "Save changes" }),
    );

    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
    expect(sent).toBe(1);
  });

  it("closes without a request when nothing changed", async () => {
    const { user, drawer } = await openEdit();

    failNext({ status: 500, path: "/issues/PLAT-31", method: "PATCH" });
    await user.click(
      within(drawer).getByRole("button", { name: "Save changes" }),
    );

    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
  });

  it("makes an estimated issue a tracker, dropping its estimate", async () => {
    const { user, drawer, services } = await openEdit("PLAT-9");

    await user.click(within(drawer).getByRole("radio", { name: /^Tracker/u }));
    await user.click(
      within(drawer).getByRole("button", { name: "Save changes" }),
    );

    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
    await expect(fetchIssue(services.api, "PLAT-9")).resolves.toMatchObject({
      type: "tracker",
      estimate: null,
    });
  });

  it("shows an archived label, and the API's refusal to keep it", async () => {
    addArchivedLabel("PLAT-31");

    const { user, drawer } = await openEdit();

    const legacy = await within(drawer).findByRole("checkbox", {
      name: /legacy\s*archived/u,
    });

    expect(legacy).toBeChecked();
    await user.click(within(drawer).getByRole("checkbox", { name: "bug" }));
    await user.click(
      within(drawer).getByRole("button", { name: "Save changes" }),
    );

    await expect(within(drawer).findByRole("alert")).resolves.toHaveTextContent(
      "Labels must be active and belong to the organisation.",
    );

    await user.click(legacy);
    await user.click(
      within(drawer).getByRole("button", { name: "Save changes" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
  });

  it("keeps what the person types while their changes load", async () => {
    const { user, drawer, services } = await openEdit();
    const title = within(drawer).getByRole("textbox", { name: "Title" });

    await user.click(title);
    await user.paste(" now");

    const current = await fetchIssue(services.api, "PLAT-31");

    await editIssue(services.api, "PLAT-31", {
      version: current.version,
      priority: 4,
    });
    await user.click(
      within(drawer).getByRole("button", { name: "Save changes" }),
    );
    await within(drawer).findByRole("alert");

    // Their changes take a while to load; the person keeps typing.
    const { promise: held, resolve: release } = Promise.withResolvers<void>();

    server.use(
      http.get(
        "*/api/v1/issues/PLAT-31",
        async () => {
          await held;
        },
        { once: true },
      ),
    );
    await user.click(
      within(drawer).getByRole("button", { name: "Load their changes" }),
    );
    await user.click(title);
    await user.paste(" too");
    release();

    await waitFor(() => {
      expect(
        within(drawer).getByRole("combobox", { name: "Priority" }),
      ).toHaveDisplayValue("Low");
    });
    expect(title).toHaveValue(
      "Stream issue changes to the web app over server-sent events now too",
    );
  });

  it("keeps the person's changes on top of theirs after a conflict", async () => {
    const { user, drawer, services } = await openEdit();
    const title = within(drawer).getByRole("textbox", { name: "Title" });

    await user.click(title);
    await user.paste(" now");

    // Someone else renames the issue and lowers its priority meanwhile.
    const current = await fetchIssue(services.api, "PLAT-31");

    await editIssue(services.api, "PLAT-31", {
      version: current.version,
      title: "Stream issue changes over SSE",
      priority: 4,
    });
    await user.click(
      within(drawer).getByRole("button", { name: "Save changes" }),
    );

    await expect(within(drawer).findByRole("alert")).resolves.toHaveTextContent(
      "Someone else changed this issue while you were editing. Load their changes: what you changed stays.",
    );
    await user.click(
      within(drawer).getByRole("button", { name: "Load their changes" }),
    );

    await expect(
      within(drawer).findByText(/You both changed: Title\./u),
    ).resolves.toBeVisible();
    expect(title).toHaveValue(
      "Stream issue changes to the web app over server-sent events now",
    );
    expect(
      within(drawer).getByRole("combobox", { name: "Priority" }),
    ).toHaveDisplayValue("Low");

    await user.click(
      within(drawer).getByRole("button", { name: "Save changes" }),
    );

    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
    await expect(fetchIssue(services.api, "PLAT-31")).resolves.toMatchObject({
      title: "Stream issue changes to the web app over server-sent events now",
      priority: 4,
    });
  });

  it("puts the API's messages under the fields after a 422", async () => {
    const { user, drawer } = await openEdit();
    const title = within(drawer).getByRole("textbox", { name: "Title" });

    await user.click(title);
    await user.paste(" now");
    failNext({ status: 422, path: "/issues/PLAT-31", method: "PATCH" });
    await user.click(
      within(drawer).getByRole("button", { name: "Save changes" }),
    );

    await within(drawer).findByText("Check the highlighted fields.");
    expect(title).toHaveAccessibleDescription("Enter a title.");
    expect(title).toHaveFocus();
    expect(title).toHaveValue(
      "Stream issue changes to the web app over server-sent events now",
    );
  });

  it("says when permission is refused", async () => {
    const { user, drawer } = await openEdit();

    await user.click(within(drawer).getByRole("textbox", { name: "Title" }));
    await user.paste(" now");
    failNext({ status: 403, path: "/issues/PLAT-31", method: "PATCH" });
    await user.click(
      within(drawer).getByRole("button", { name: "Save changes" }),
    );

    await expect(within(drawer).findByRole("alert")).resolves.toHaveTextContent(
      "You do not have permission to do that.",
    );
  });

  it("asks before leaving the page with a changed field", async () => {
    const { user, drawer, router } = await openEdit();

    await user.click(within(drawer).getByRole("textbox", { name: "Title" }));
    await user.paste(" now");
    void router.navigate({ to: "/issues/mine" });

    await expect(within(drawer).findByRole("alert")).resolves.toHaveTextContent(
      "Discard your changes? What you entered is lost.",
    );

    await user.click(
      within(drawer).getByRole("button", { name: "Keep editing" }),
    );

    expect(router.state.location.pathname).toBe("/issues/PLAT-31");
    expect(
      within(drawer).getByRole("textbox", { name: "Title" }),
    ).toHaveDisplayValue(/ now$/u);
  });
});
