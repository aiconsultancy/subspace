import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { afterEach, describe, expect, it } from "vitest";

import { resetIssueStore } from "@/mocks/handlers/issues-store.ts";
import { failNext } from "@/mocks/state.ts";
import { headerEdit, loaded } from "@/pages/issues/test-helpers.ts";
import { renderApp } from "@/test/render.tsx";

async function openEdit(key = "PLAT-31") {
  const user = userEvent.setup();
  const rendered = await renderApp(`/issues/${key}`);

  await loaded("Comments");
  await user.click(headerEdit());

  const drawer = await screen.findByRole("dialog", { name: /^Edit/u });

  return { user, drawer, ...rendered };
}

describe("the Edit drawer", () => {
  afterEach(() => {
    resetIssueStore();
  });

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
    await loaded("Live updates for the web app");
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

  it("offers their changes after a conflict", async () => {
    const { user, drawer } = await openEdit();
    const title = within(drawer).getByRole("textbox", { name: "Title" });

    await user.click(title);
    await user.paste(" now");
    failNext({ status: 409, path: "/issues/PLAT-31", method: "PATCH" });
    await user.click(
      within(drawer).getByRole("button", { name: "Save changes" }),
    );

    await expect(within(drawer).findByRole("alert")).resolves.toHaveTextContent(
      "Someone else changed this issue while you were editing.",
    );
    await user.click(
      within(drawer).getByRole("button", { name: "Load their changes" }),
    );

    await waitFor(() => {
      expect(title).toHaveValue(
        "Stream issue changes to the web app over server-sent events",
      );
    });
    expect(within(drawer).queryByRole("alert")).not.toBeInTheDocument();
  });
});
