import { waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { templateIds } from "@/mocks/fixtures/document-templates.ts";
import { failNext } from "@/mocks/state.ts";
import {
  drawer,
  edit,
  openOrganisation,
  openProject,
  rows,
} from "@/test/document-templates.ts";
import { holdNextRequest } from "@/test/hold-request.ts";
import { call, send } from "@/test/mock-requests.ts";
import { goOffline } from "@/test/offline.ts";

import type { DocumentTemplate } from "@/integrations/documents/types.ts";

const path = "/api/v1/document-templates";
const answer = "Answer for the support guide";

const saved = async (id: string) =>
  (await call<DocumentTemplate>(`/document-templates/${id}`)).body;

/** Saves a template as someone else does meanwhile. */
const changeElsewhere = async (id: string, change: Record<string, unknown>) =>
  send("PUT", `/document-templates/${id}`, {
    ...(await saved(id)),
    ...change,
  });

describe("editing a template", () => {
  it("changes its title and type, and does not go without a title", async () => {
    const { panel, user } = await openProject();
    const form = await edit(user, panel, answer);
    const title = form.getByLabelText("Title");

    expect(form.getByLabelText("Type")).toHaveDisplayValue("Runbook");
    expect(
      form.getByRole("textbox", { name: "Markdown content" }),
    ).toHaveDisplayValue(/^# What the customer asks/u);
    await user.clear(title);
    await user.click(form.getByRole("button", { name: "Save template" }));
    expect(title).toHaveAccessibleDescription("Enter a title.");
    expect(title).toHaveFocus();
    await user.type(title, "Support answer");
    await user.selectOptions(form.getByLabelText("Type"), "No type");
    await user.click(form.getByRole("button", { name: "Save template" }));

    const button = await panel.findByRole("button", {
      name: "Edit Support answer",
    });

    await waitFor(() => {
      expect(button).toHaveFocus();
    });
    await expect(saved(templateIds.supportAnswer)).resolves.toMatchObject({
      title: "Support answer",
      documentTypeId: null,
      version: 4,
    });
  });

  it("keeps a retired type unless the person chooses another", async () => {
    const { panel, user } = await openOrganisation();
    const form = await edit(user, panel, "Handover to another team");

    await expect(
      form.findByRole("option", { name: "Handover (retired)" }),
    ).resolves.toHaveProperty("selected", true);
    await user.type(form.getByLabelText("Title"), "!");
    await user.click(form.getByRole("button", { name: "Save template" }));
    await panel.findByText("Handover to another team!");
    expect(rows(panel)[1]).toMatch(/Handover \(retired\) · Edited/u);
  });

  it("keeps the text when the save is refused, and asks before it is lost", async () => {
    const { panel, user } = await openProject();
    const form = await edit(user, panel, answer);

    const text = form.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Markdown content",
    });

    await user.type(text, " Mine.");
    failNext({ status: 403, path, method: "PUT" });
    await user.click(form.getByRole("button", { name: "Save template" }));
    await expect(form.findByRole("alert")).resolves.toHaveTextContent(
      "You do not have permission to do that.",
    );
    expect(text.value).toMatch(/ Mine\.$/u);
    await user.keyboard("{Escape}");
    expect(
      form.getByText("Discard your changes? What you entered is lost."),
    ).toBeVisible();
    await user.click(form.getByRole("button", { name: "Keep editing" }));
    expect(text.value).toMatch(/ Mine\.$/u);
  });

  it("keeps the text when there is no connection", async () => {
    const { panel, user } = await openProject();

    await user.click(panel.getByRole("button", { name: "New template" }));

    const form = await drawer("New template");

    await user.type(form.getByLabelText("Title"), "Trial notes");
    goOffline();
    await user.click(form.getByRole("button", { name: "Create template" }));
    await expect(form.findByRole("alert")).resolves.toHaveTextContent(
      /could not reach the server/u,
    );
    expect(form.getByLabelText("Title")).toHaveValue("Trial notes");
  });

  it("stays open until the API has answered", async () => {
    const { panel, user } = await openProject();
    const form = await edit(user, panel, answer);
    const held = holdNextRequest(`*${path}/:id`, "put");

    await user.type(form.getByLabelText("Title"), "!");
    await user.click(form.getByRole("button", { name: "Save template" }));
    await form.findByRole("button", { name: "Saving…" });
    expect(form.getByLabelText("Title")).toHaveAttribute("readonly");
    await user.keyboard("{Escape}");
    await user.click(form.getByRole("button", { name: "Close" }));
    expect(form.getByLabelText("Title")).toBeVisible();
    held.release();
    await expect(panel.findByText(`${answer}!`)).resolves.toBeVisible();
  });

  it("shows a change by someone else beside the person's own before it saves over it", async () => {
    const { panel, user } = await openProject();
    const form = await edit(user, panel, answer);

    await user.type(
      form.getByRole("textbox", { name: "Markdown content" }),
      " Mine.",
    );
    await changeElsewhere(templateIds.supportAnswer, {
      title: "Their title",
      content: "Their text",
    });
    await user.click(form.getByRole("button", { name: "Save template" }));

    const notice = within(await form.findByRole("alert"));

    await user.click(await notice.findByText("The template now"));
    expect(notice.getByText("Their title · Runbook")).toBeVisible();
    expect(notice.getByText("Their text")).toBeVisible();

    // Saving again changes nothing before the person has decided.
    await user.click(form.getByRole("button", { name: "Save template" }));
    await expect(saved(templateIds.supportAnswer)).resolves.toMatchObject({
      content: "Their text",
    });
    await user.click(notice.getByRole("button", { name: "Keep my edits" }));
    // A field that the person left alone takes the other change.
    expect(form.getByLabelText("Title")).toHaveValue("Their title");
    await user.click(form.getByRole("button", { name: "Save template" }));
    await panel.findByText("Their title");
    await expect(saved(templateIds.supportAnswer)).resolves.toMatchObject({
      content: expect.stringMatching(/ Mine\.$/u),
      version: 5,
    });
  });
});
