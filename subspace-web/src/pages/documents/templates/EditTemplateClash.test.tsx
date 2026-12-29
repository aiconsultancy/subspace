import { within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { templateIds } from "@/mocks/fixtures/document-templates.ts";
import { edit, openProject, savedTemplate } from "@/test/document-templates.ts";
import { send } from "@/test/mock-requests.ts";

const answer = "Answer for the support guide";
const id = templateIds.supportAnswer;

/** Opens the template to edit, with the steps of a clash over it. */
async function openAnswer() {
  const { panel, user } = await openProject();
  const form = await edit(user, panel, answer);

  const save = async () =>
    user.click(form.getByRole("button", { name: "Save template" }));

  return {
    panel,
    user,
    form,
    save,
    title: form.getByLabelText("Title"),
    text: form.getByRole("textbox", { name: "Markdown content" }),
    /** Saves after somebody else did, and keeps the person's edits. */
    clash: async (change: Record<string, unknown>) => {
      await send("PUT", `/document-templates/${id}`, {
        ...(await savedTemplate(id)),
        ...change,
      });
      await save();
      await user.click(
        await form.findByRole("button", { name: "Keep my edits" }),
      );
    },
  };
}

describe("a template that someone else saved meanwhile", () => {
  it("shows a change by someone else beside the person's own before it saves over it", async () => {
    const { form, panel, save, text, user } = await openAnswer();

    await user.type(text, " Mine.");
    await send("PUT", `/document-templates/${id}`, {
      ...(await savedTemplate(id)),
      title: "Their title",
      content: "Their text",
    });
    await save();

    const notice = within(await form.findByRole("alert"));

    await user.click(await notice.findByText("The template now"));
    expect(notice.getByText("Their title · Runbook")).toBeVisible();
    expect(notice.getByText("Their text")).toBeVisible();

    await user.click(notice.getByRole("button", { name: "Keep my edits" }));
    // A field that the person left alone takes the other change.
    expect(form.getByLabelText("Title")).toHaveValue("Their title");
    await save();
    await panel.findByText("Their title");
    await expect(savedTemplate(id)).resolves.toMatchObject({
      content: expect.stringMatching(/ Mine\.$/u),
      version: 5,
    });
  });

  it("can only be saved once the person has decided", async () => {
    const { form, save, title, user } = await openAnswer();
    const button = form.getByRole("button", { name: "Save template" });

    await user.type(title, "!");
    await send("PUT", `/document-templates/${id}`, {
      ...(await savedTemplate(id)),
      title: "Their title",
    });
    await save();

    const keep = await form.findByRole("button", { name: "Keep my edits" });

    expect(button).toBeDisabled();
    // Nor with Enter in a field.
    await user.type(title, "{Enter}");
    await expect(savedTemplate(id)).resolves.toMatchObject({
      title: "Their title",
    });
    await user.click(keep);
    expect(button).toBeEnabled();
  });

  it("replaces a field that the person changed back", async () => {
    const { clash, form, panel, save, text, title, user } = await openAnswer();

    // Without the space that saving leaves out, it is the title that was there.
    await user.type(title, "!{Backspace} ");
    await user.type(text, " Mine.");
    await clash({ title: "Their title" });
    expect(form.getByLabelText("Title")).toHaveValue("Their title");
    await save();
    await panel.findByText("Their title");
    await expect(savedTemplate(id)).resolves.toMatchObject({
      title: "Their title",
      content: expect.stringMatching(/ Mine\.$/u),
    });
  });

  it("replaces a field that said the same as the person at an earlier clash", async () => {
    const { clash, form, text, title, user } = await openAnswer();

    await user.clear(title);
    await user.type(title, "Support answer");
    await user.type(text, " Mine.");
    await clash({ title: "Support answer" });
    await clash({ title: "Third title" });
    expect(form.getByLabelText("Title")).toHaveValue("Third title");
    expect(
      form.getByRole("textbox", { name: "Markdown content" }),
    ).toHaveDisplayValue(/ Mine\.$/u);
  });

  it("keeps what the person wrote over two clashes", async () => {
    const { clash, form, title, user } = await openAnswer();

    await user.clear(title);
    await user.type(title, "Mine");
    await clash({ title: "Their title" });
    await clash({ title: "Third title", content: "Their text" });
    expect(form.getByLabelText("Title")).toHaveValue("Mine");
    expect(
      form.getByRole("textbox", { name: "Markdown content" }),
    ).toHaveDisplayValue("Their text");
  });

  it("goes back to Markdown when Formatted could not keep their text", async () => {
    const { clash, form, title, user } = await openAnswer();

    await user.click(form.getByRole("button", { name: "Formatted" }));
    await form.findByRole("textbox", { name: "Formatted content" });
    await user.type(title, "!");
    await clash({ content: "- [x] Get approval" });
    expect(
      form.getByRole("textbox", { name: "Markdown content" }),
    ).toHaveDisplayValue("- [x] Get approval");
    // The button that had the focus is gone.
    expect(form.getByLabelText("Title")).toHaveFocus();
    await user.click(form.getByRole("button", { name: "Formatted" }));
    expect(
      form.getByText(/^Keep editing in Markdown to preserve task lists/u),
    ).toBeVisible();
  });
});
