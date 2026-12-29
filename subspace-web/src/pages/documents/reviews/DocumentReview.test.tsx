import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { mobileDraft } from "@/mocks/fixtures/document-reviews.ts";
import { architectureId, mobilePlanId } from "@/mocks/fixtures/documents.ts";
import { replace } from "@/mocks/handlers/documents-store.ts";
import { click, field } from "@/test/draft-editor.ts";
import { renderApp } from "@/test/render.tsx";

const plan = `/projects/MOB/documents/${mobilePlanId}`;

const published = () =>
  screen.getByRole("article", { name: "Mobile release plan" });

describe("reviewing a shared document draft", () => {
  it("compares the exact draft, then publishes it as the next revision", async () => {
    const { container } = await renderApp(plan);
    await click("Compare draft");
    expect(published()).toHaveTextContent("15 January");
    expect(
      screen.getByRole("textbox", { name: "Draft 1 · Mobile release plan" }),
    ).toHaveValue(mobileDraft.content);
    await expect(axe(container)).resolves.toHaveNoViolations();
    await click("Approve and publish draft 1");
    await screen.findByText("Published as revision 2.");
    await waitFor(() => {
      expect(published()).toHaveTextContent("22 January");
    });
  });

  it("requests changes on the selected passage without publishing", async () => {
    await renderApp(plan);
    await click("Compare draft");

    const text = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Draft 1 · Mobile release plan",
    });

    const start = text.value.indexOf("22 January");
    text.focus();
    text.setSelectionRange(start, start + 10);
    fireEvent.select(text);
    expect(screen.getByRole("button", { name: "Remove quote" })).toBeVisible();
    await userEvent.type(
      screen.getByRole("textbox", { name: "Feedback" }),
      "Check the trial date.",
    );
    await click("Hide comparison");
    await click("Compare draft");
    await click("Request changes");
    await screen.findByText("Changes requested");
    expect(screen.getByText("Check the trial date.")).toBeVisible();
    expect(screen.getByText("22 January")).toBeVisible();
    expect(published()).toHaveTextContent("15 January");
  });

  it("retains edits after a stale save and requires an explicit retry", async () => {
    await renderApp(plan);
    await click("Edit shared draft");

    const text = await screen.findByRole("textbox", {
      name: "Markdown content",
    });

    fireEvent.change(text, { target: { value: "A longer trial." } });
    replace(mobilePlanId, { parentId: null });
    await click("Save shared draft");
    await screen.findByRole("button", {
      name: "Keep my edits on the latest version",
    });
    expect(text).toHaveValue("A longer trial.");
    expect(
      screen.getByRole("button", { name: "Save shared draft" }),
    ).toBeDisabled();
    await click("Keep my edits on the latest version");
    await click("Save shared draft");
    await click("Request review of draft 2");
    await screen.findByText("In review");
    await click("Compare draft");
    expect(
      screen.queryByRole("button", { name: "Approve and publish draft 2" }),
    ).toBeNull();
    expect(published()).toHaveTextContent("15 January");
  });

  it("lets a lead enable reviews for a home and share a copy without discarding the private draft", async () => {
    await renderApp(`/projects/PLAT/documents/${architectureId}`);
    await click("Details");

    const mode = await screen.findByRole("combobox", {
      name: "Reviewers for Platform API",
    });

    expect(mode).toHaveValue("off");
    await userEvent.selectOptions(mode, "home-managers");
    await click("Save review policy");
    await screen.findByRole("button", { name: "New shared draft" });
    await click("Edit document");
    await screen.findByRole("textbox", { name: "Markdown content" });
    fireEvent.change(field(), { target: { value: "A new section." } });
    await click("Save draft");
    await screen.findByText("Saved privately");
    await click("Share a copy…");
    await click("Save shared draft");
    await screen.findByRole("button", { name: "Request review of draft 1" });
    await click("Resume draft");
    expect(field()).toHaveValue("A new section.");
  });
});
