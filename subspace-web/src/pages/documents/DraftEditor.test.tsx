import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { assert, describe, expect, it, onTestFinished } from "vitest";

import {
  architectureId,
  issueDocumentIds,
} from "@/mocks/fixtures/documents.ts";
import { failNext, setPersona } from "@/mocks/state.ts";
import { writeDraft } from "@/integrations/documents/api.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

const project = `/projects/PLAT/documents/${architectureId}`;
const issue = "/documents/PLAT-DOC-4";

const target = {
  project: "PLAT",
  kind: "issue",
  documentId: issueDocumentIds.platDoc4,
} as const;

const path = `/projects/PLAT/document-drafts/issue/${issueDocumentIds.platDoc4}`;

async function click(name: string) {
  await userEvent.click(await screen.findByRole("button", { name }));
}

function markdown() {
  return screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: "Markdown content",
  });
}

function edit(value: string) {
  fireEvent.change(markdown(), { target: { value } });
}

describe("private document editing", () => {
  it.each([issue, project])(
    "rejects overflow without truncating the draft on %s",
    async (route) => {
      await renderApp(route);
      await click("Edit document");
      const save = await screen.findByRole("button", { name: "Save draft" });
      const publish = screen.getByRole("button", { name: "Publish revision" });

      for (const length of [65_536, 65_537]) {
        edit("a".repeat(length));
        expect(save).toBeEnabled();
      }

      const full = "界".repeat(199_998) + "🚀";
      edit(full + "!");
      expect(
        screen.getByText("Keep the document to 200,000 characters or fewer."),
      ).toBeVisible();
      expect(save).toBeDisabled();
      expect(publish).toBeDisabled();
      expect(markdown()).toHaveValue(full + "!");
    },
  );

  it.each([issue, project])(
    "resumes and publishes a full-length draft on %s",
    async (route) => {
      await renderApp(route);
      await click("Edit document");
      const full = "界".repeat(199_998) + "🚀";
      edit(full);
      expect(screen.queryByText(/Keep the document/u)).toBeNull();
      await click("Save draft");
      await screen.findByText("Saved privately");
      await click("Close editor");
      await click("Resume draft");
      expect(markdown()).toHaveValue(full);
      await click("Publish revision");
      await click("Edit document");
      expect(markdown()).toHaveValue(full);
    },
  );

  it("opens a project editor with labelled controls", async () => {
    const { container } = await renderApp(`${project}?revision=3`);
    await click("Edit document");
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("resumes a private project draft before publication", async () => {
    await renderApp(`${project}?revision=3`);
    await click("Edit document");
    expect(
      screen.getByRole("button", { name: "Publish revision" }),
    ).toBeDisabled();
    edit("The revised architecture.");
    await expect(screen.findByText("Saved privately")).resolves.toBeVisible();
    await click("Close editor");
    expect(screen.getByRole("article")).not.toHaveTextContent(
      "The revised architecture.",
    );
    await click("Resume draft");
    expect(markdown()).toHaveValue("The revised architecture.");
    await click("Publish revision");
    await waitFor(() => {
      expect(screen.getByRole("article")).toHaveTextContent(
        "The revised architecture.",
      );
    });
    await expect(
      screen.findByRole("link", { name: "Revision 4" }),
    ).resolves.toHaveAttribute("aria-current", "page");
  });

  it("restores an earlier issue revision privately, then discards it", async () => {
    await renderApp(`${issue}?revision=2`);
    await click("Restore as draft");
    // Revision 2 ends here: the later rounds are not in it.
    expect(markdown().value).toMatch(/Nobody has to sign in again\.$/u);
    await click("Save draft");
    await screen.findByText("Saved privately");
    await click("Discard draft");
    await click("Discard");
    await userEvent.click(
      await screen.findByRole("link", { name: "Revision 5" }),
    );
    await click("Edit document");
    expect(markdown().value).toContain(
      "They can sign out one device or all the others.",
    );
  });

  it("closes a confirmed restoration without re-opening the replacement prompt", async () => {
    await renderApp(`${issue}?revision=2`);
    await click("Restore as draft");
    edit("Keep the saved version");
    await click("Save draft");
    await screen.findByText("Saved privately");
    await click("Close editor");
    await click("Restore as draft");
    await click("Replace draft");
    await click("Close editor");
    await click("Leave");
    await screen.findByRole("article");
    expect(
      screen.queryByText("Replace your private draft?"),
    ).not.toBeInTheDocument();
  });

  it("keeps local edits after another tab saves, including when leaving is cancelled", async () => {
    const { services } = await renderApp(issue);
    await click("Edit document");

    await writeDraft(services.api, target, {
      action: "save",
      body: {
        title: "Other title",
        content: "Other tab",
        baseRevision: 5,
      },
    });
    edit("Local text");
    await click("Save draft");
    await screen.findByText("Your draft changed in another tab.");
    expect(markdown()).toHaveValue("Local text");
    expect(
      screen.getByRole("button", { name: "Publish revision" }),
    ).toBeDisabled();
    await click("Close editor");
    await click("Keep editing");
    expect(markdown()).toHaveValue("Local text");
    await click("Close editor");
    await click("Leave");
    await click("Resume draft");
    expect(markdown()).toHaveValue("Other tab");
  });

  it("compares a newer publication before explicitly rebasing and publishing", async () => {
    const { services } = await renderApp(`${issue}?revision=5`);
    await click("Edit document");
    edit("My draft");
    await click("Save draft");
    await screen.findByText("Saved privately");
    setPersona("contributor");

    const saved = await writeDraft(services.api, target, {
      action: "save",
      body: {
        title: "New title",
        content: "New text",
        baseRevision: 5,
      },
    });

    assert.isNotNull(saved.draft);
    await writeDraft(services.api, target, {
      action: "publish",
      body: { token: saved.draft.token },
    });
    setPersona("admin");
    await click("Publish revision");
    await screen.findByText("A newer revision was published.");
    expect(markdown()).toHaveValue("My draft");
    await click("Keep my edits on revision 6");
    await click("Keep my edits");
    await click("Save draft");
    await screen.findByText("Saved privately");
    await click("Publish revision");
    await expect(
      screen.findByRole("link", { name: "Revision 7" }),
    ).resolves.toHaveAttribute("aria-current", "page");
    await click("Edit document");
    expect(markdown()).toHaveValue("My draft");
  });

  it.each([
    [issue, "[notes]: https://example.test/notes", "reference definitions"],
    [project, "- [x] Review changes", "task lists"],
  ] as const)(
    "preserves Markdown on a blocked mode change and autosave on %s",
    async (route, syntax, reason) => {
      const { container } = await renderApp(route);
      await click("Edit document");
      const source = `# Notes\n\n${syntax}`;
      edit(source);
      await click("Formatted");
      expect(screen.getByRole("alert")).toHaveTextContent(reason);
      expect(screen.getByRole("button", { name: "Markdown" })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      expect(markdown()).toHaveValue(source);
      await expect(axe(container)).resolves.toHaveNoViolations();
      const changed = source.replace("Notes", "Plan");
      edit(changed);
      await screen.findByText("Saved privately");
      await click("Close editor");
      await click("Resume draft");
      expect(markdown()).toHaveValue(changed);
    },
  );

  it("allows formatted edits after removing unsupported syntax", async () => {
    await renderApp(issue);
    await click("Edit document");
    edit("- [ ] Task");
    await click("Formatted");
    expect(screen.getByRole("alert")).toHaveTextContent("task lists");
    edit("Plain text");
    await click("Formatted");

    const editor = await screen.findByRole("textbox", {
      name: "Formatted content",
    });

    fireEvent.paste(editor, { clipboardData: { getData: () => "More " } });
    await click("Markdown");
    expect(markdown()).toHaveValue("More Plain text");
  });

  it("keeps literal Markdown when switching modes without edits", async () => {
    await renderApp(project);
    await click("Edit document");
    const source = "_source_  \n\n| x | y |\n|---|---|\n| 1 | 2 |\n";
    edit(source);
    await click("Formatted");
    await screen.findByRole("textbox", { name: "Formatted content" });
    await click("Markdown");
    expect(markdown()).toHaveValue(source);
  });

  it("keeps archived sources and readers without edit rights read-only", async () => {
    const archived = await renderApp("/documents/PLAT-DOC-2");
    await screen.findByText(/This document is archived/u);
    expect(screen.queryByRole("button", { name: "Edit document" })).toBeNull();
    archived.unmount();
    await renderApp(project, { persona: "viewer" });
    await screen.findByRole("article");
    expect(screen.queryByRole("button", { name: "Edit document" })).toBeNull();
  });

  it("publishes a saved issue draft independently of the project route", async () => {
    await renderApp(issue);
    await click("Edit document");
    edit("The draft");
    await click("Save draft");
    await screen.findByText("Saved privately");
    await click("Publish revision");
    await click("Edit document");
    expect(markdown()).toHaveValue("The draft");
  });

  it("advises checking the edits only when they could be at fault", async () => {
    await renderApp(issue);
    await click("Edit document");
    edit("Kept text");
    server.use(
      http.put(
        `*/api/v1${path}`,
        () =>
          HttpResponse.json(
            { title: "Conflict", status: 409, detail: "Drafts are closed." },
            { status: 409 },
          ),
        { once: true },
      ),
    );
    await click("Save draft");
    await screen.findByText("Drafts are closed.");
    expect(screen.queryByText(/Check your edits/u)).toBeNull();

    failNext({ method: "PUT", path: "document-drafts", status: 500 });
    await click("Save draft");
    await screen.findByText(/Check your edits and try again/u);
    expect(markdown()).toHaveValue("Kept text");
  });

  it("leaves a refused draft hidden after editing access is revoked", async () => {
    await renderApp(issue);
    await click("Edit document");
    edit("Private text");
    failNext({ method: "PUT", path: "document-drafts", status: 403 });
    await click("Save draft");
    await screen.findByText(/Editing is unavailable/u);
    expect(
      screen.queryByRole("textbox", { name: "Markdown content" }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit document" })).toBeNull();
  });

  it("preserves typing during a save and uses its token for the next save", async () => {
    const held = Promise.withResolvers<void>();
    onTestFinished(() => {
      held.resolve();
    });
    server.use(
      http.put(
        `*/api/v1${path}`,
        async () => {
          await held.promise;
        },
        { once: true },
      ),
    );
    await renderApp(issue);
    await click("Edit document");
    edit("First");
    await click("Save draft");
    await screen.findByText("Saving…");
    edit("Second");
    expect(
      screen.getByRole("button", { name: "Publish revision" }),
    ).toBeDisabled();
    held.resolve();
    await screen.findByText("Unsaved changes");
    await click("Save draft");
    await screen.findByText("Saved privately");
    await click("Close editor");
    await click("Resume draft");
    expect(markdown()).toHaveValue("Second");
  });

  it.each([
    ["Close editor", "Keep editing"],
    ["Discard draft", "Cancel"],
  ])(
    "keeps focus on %s through the save that follows its question",
    async (name, keep) => {
      const held = Promise.withResolvers<void>();
      onTestFinished(() => {
        held.resolve();
      });
      server.use(
        http.put(
          `*/api/v1${path}`,
          async () => {
            await held.promise;
          },
          { once: true },
        ),
      );
      await renderApp(issue);
      await click("Edit document");
      const button = await screen.findByRole("button", { name });

      // In one step, so that the question opens before the automatic save.
      edit("Kept text");
      button.focus();
      fireEvent.click(button);
      await click(keep);
      await screen.findByText("Saving…");

      // A button that is off keeps focus here, but not in a browser.
      expect(button).toHaveFocus();
      expect(button.matches(":enabled[aria-disabled=true]")).toBe(true);
      await userEvent.keyboard("{Enter}");
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();

      held.resolve();
      await screen.findByText("Saved privately");
      expect(button).toHaveFocus();
      expect(button.matches(":enabled[aria-disabled=false]")).toBe(true);
    },
  );

  it("checks all project sources before offering to edit", async () => {
    failNext({ method: "GET", path: "document-drafts", status: 403 });
    await renderApp(project);
    await screen.findByText(/Editing is unavailable/u);
    expect(screen.queryByRole("button", { name: "Edit document" })).toBeNull();
    expect(screen.getByRole("article")).toBeVisible();
  });

  it("warns before navigation when a save fails", async () => {
    await renderApp(issue);
    await click("Edit document");
    edit("Unsaved");
    failNext({ method: "PUT", path: "document-drafts", status: 500 });
    await click("Save draft");
    await screen.findByText(/Autosave paused/u);
    await userEvent.click(screen.getByRole("link", { name: "Documents" }));
    await click("Keep editing");
    expect(markdown()).toHaveValue("Unsaved");
    await click("Save draft");
    await screen.findByText("Saved privately");
    await userEvent.click(screen.getByRole("link", { name: "Documents" }));
    await expect(
      screen.findByRole("heading", { level: 1, name: "Documents" }),
    ).resolves.toBeVisible();
  });
});
