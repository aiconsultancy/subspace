import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";

import { resetIssueStore } from "@/mocks/handlers/issues-store.ts";
import { failNext } from "@/mocks/state.ts";
import { loaded } from "@/pages/issues/test-helpers.ts";
import { renderApp } from "@/test/render.tsx";

import type { Persona } from "@/mocks/state.ts";

async function activity(persona: Persona = "admin") {
  const user = userEvent.setup();
  const rendered = await renderApp("/issues/PLAT-31", { persona });

  await loaded("Comments");

  const panel = screen.getByRole("region", { name: "Activity" });

  return { user, panel, ...rendered };
}

/** The comment article whose text includes `text`. */
function article(panel: HTMLElement, text: string) {
  const found = within(panel)
    .getAllByRole("article")
    .find((item) => item.textContent.includes(text));

  if (!found) throw new Error(`No comment with “${text}”`);

  return found;
}

/** The form a field belongs to. */
function formOf(field: HTMLElement) {
  const form = field.closest("form");

  if (!form) throw new Error("The field is not in a form");

  return form;
}

describe("the conversation", () => {
  afterEach(() => {
    resetIssueStore();
  });

  it("lists what happened, with the logged decision's key", async () => {
    const { panel } = await activity();

    expect(
      within(panel).getByText("moved this to In progress"),
    ).toBeInTheDocument();
    await expect(
      within(panel).findByText("logged D-00042-PLAT"),
    ).resolves.toBeInTheDocument();
    expect(
      within(panel).getByText("This comment was deleted."),
    ).toBeInTheDocument();
    expect(
      within(panel).getByText("Resolved by Rui Barros"),
    ).toBeInTheDocument();
  });

  it("posts a comment, and asks for text first", async () => {
    const { user, panel } = await activity();

    await user.click(within(panel).getByRole("button", { name: "Comment" }));
    expect(within(panel).getByRole("alert")).toHaveTextContent(
      "Write a comment first.",
    );

    await user.type(
      within(panel).getByRole("textbox", { name: "Add a comment" }),
      "Looks good.",
    );
    await user.click(within(panel).getByRole("button", { name: "Comment" }));

    await expect(
      within(panel).findByText("Looks good."),
    ).resolves.toBeInTheDocument();
    expect(
      within(panel).getByRole("textbox", { name: "Add a comment" }),
    ).toHaveValue("");
  });

  it("replies to a thread and resolves it", async () => {
    const { user, panel } = await activity();
    const root = article(panel, "Should the stream share");

    await user.click(within(root).getByRole("button", { name: "Reply" }));
    const box = within(panel).getByRole("textbox", { name: "Reply" });

    await user.type(box, "Agreed.");
    await user.click(
      within(formOf(box)).getByRole("button", { name: "Reply" }),
    );
    await within(panel).findByText("Agreed.");

    await user.click(
      within(article(panel, "Should the stream share")).getByRole("button", {
        name: "Resolve thread",
      }),
    );

    await expect(
      within(panel).findByText("Resolved by Ada Kim"),
    ).resolves.toBeInTheDocument();
  });

  it("edits an own comment, and reloads after a conflict", async () => {
    const { user, panel } = await activity();
    const own = article(panel, "Proxies buffer responses");

    await user.click(within(own).getByRole("button", { name: "Edit" }));

    const box = within(panel).getByRole("textbox", { name: "Edit comment" });

    await user.type(box, " Thanks.");
    failNext({ status: 409, path: "/comments/", method: "PUT" });
    await user.click(within(panel).getByRole("button", { name: "Save" }));

    await expect(within(panel).findByRole("alert")).resolves.toHaveTextContent(
      "Someone else changed this comment while you were working.",
    );
    await user.click(within(panel).getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(
        within(panel).queryByRole("textbox", { name: "Edit comment" }),
      ).not.toBeInTheDocument();
    });
  });

  it("lets viewers read, with no way to write", async () => {
    const { panel } = await activity("viewer");

    expect(
      within(panel).getByText("Viewers can read comments but not add them."),
    ).toBeInTheDocument();
    expect(
      within(panel).queryByRole("button", { name: "Reply" }),
    ).not.toBeInTheDocument();
    expect(
      within(panel).queryByRole("textbox", { name: "Add a comment" }),
    ).not.toBeInTheDocument();
  });
});
