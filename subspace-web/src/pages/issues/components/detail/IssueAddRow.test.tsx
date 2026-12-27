import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it, onTestFinished } from "vitest";

import { issueKeys } from "@/integrations/issues/keys.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

import type { Persona } from "@/mocks/state.ts";

// PLAT-5 has no description, evidence or attachments.
const key = "PLAT-5";
const patient = { timeout: 10_000 };
const attachmentsRoute = `*/api/v1/issues/${key}/attachments`;
const evidenceRoute = "*/api/v1/issues/:id/evidence";

async function openIssue(persona: Persona = "admin", path = `/issues/${key}`) {
  const user = userEvent.setup();
  const rendered = await renderApp(path, { persona });

  await screen.findByRole("region", { name: "Activity" }, patient);

  return { user, ...rendered };
}

function row() {
  return within(screen.getByRole("group", { name: "Add to this issue" }));
}

function actions() {
  return row()
    .queryAllByRole("button")
    .map((button) => button.textContent);
}

async function openEmptyIssue() {
  const opened = await openIssue();

  await row().findByRole("button", { name: "Add evidence" }, patient);

  return opened;
}

function boxes() {
  return screen
    .queryAllByRole("region", { name: /^(Description|Evidence|Attachments)/u })
    .map((box) => box.getAttribute("aria-label") ?? box.textContent);
}

function dragOf(...files: File[]) {
  return { dataTransfer: { files, types: ["Files"] } };
}

const notes = new File(["notes"], "notes.md", { type: "text/markdown" });

/** Leaves every upload to the issue waiting for its reply. */
function holdUploads() {
  const held = Promise.withResolvers<Response>();

  onTestFinished(() => {
    held.resolve(HttpResponse.json({}, { status: 500 }));
  });
  server.use(http.post(attachmentsRoute, async () => held.promise));
}

describe("the Add row on an empty issue", { timeout: 30_000 }, () => {
  it("offers an editor each missing part in one row, without empty boxes", async () => {
    const { container } = await openEmptyIssue();

    expect(actions()).toStrictEqual([
      "Add description",
      "Add evidence",
      "Add files",
      "Show removed files",
    ]);
    expect(boxes()).toStrictEqual([]);
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("shows a viewer neither the row nor empty boxes", async () => {
    const { services, container } = await openIssue("viewer");

    await waitFor(() => {
      expect(
        services.queryClient.getQueryData(issueKeys.attachments(key)),
      ).toStrictEqual([]);
      expect(screen.queryByText(/^Loading/u)).not.toBeInTheDocument();
    });
    expect(
      screen.queryByRole("group", { name: "Add to this issue" }),
    ).not.toBeInTheDocument();
    expect(boxes()).toStrictEqual([]);
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("opens the editor on the description, and Cancel returns to the button", async () => {
    const { user } = await openEmptyIssue();
    const add = row().getByRole("button", { name: "Add description" });

    await user.click(add);

    const drawer = within(
      await screen.findByRole("dialog", { name: "Edit issue" }),
    );

    await waitFor(() => {
      expect(
        drawer.getByRole("textbox", { name: "Description" }),
      ).toHaveFocus();
    });
    await user.click(drawer.getByRole("button", { name: "Cancel" }));
    await waitFor(() => {
      expect(add).toHaveFocus();
    });

    // Edit still starts on the title.
    await user.click(screen.getByRole("button", { name: "Edit" }));
    await waitFor(() => {
      expect(screen.getByRole("textbox", { name: "Title" })).toHaveFocus();
    });
  });

  it("puts a saved description in place of its button, with focus on it", async () => {
    const { user } = await openEmptyIssue();

    await user.click(row().getByRole("button", { name: "Add description" }));
    await user.type(
      await screen.findByRole("textbox", { name: "Description" }),
      "Shows whether the page is live.",
    );
    await user.click(screen.getByRole("button", { name: "Save changes" }));

    const description = await screen.findByRole("region", {
      name: "Description",
    });

    expect(description).toHaveTextContent("Shows whether the page is live.");
    await waitFor(() => {
      expect(description).toHaveFocus();
    });
    expect(actions()).toStrictEqual([
      "Add evidence",
      "Add files",
      "Show removed files",
    ]);
  });

  it("opens the evidence form, and Cancel returns to the button", async () => {
    const { user } = await openEmptyIssue();
    const add = row().getByRole("button", { name: "Add evidence" });

    await user.click(add);

    const panel = within(screen.getByRole("region", { name: /^Evidence/u }));
    const form = within(panel.getByRole("form", { name: "Add evidence" }));

    expect(
      form.getByRole("textbox", { name: "What does it show?" }),
    ).toHaveFocus();
    expect(add).toHaveAttribute("aria-expanded", "true");
    expect(document.querySelector("#issue-evidence")).toContainElement(
      form.getByRole("button", { name: "Cancel" }),
    );
    await user.click(form.getByRole("button", { name: "Cancel" }));
    expect(add).toHaveFocus();
    expect(boxes()).toStrictEqual([]);
  });

  it("moves Add evidence and its focus to the panel with the first entry", async () => {
    const { user } = await openEmptyIssue();

    await user.click(row().getByRole("button", { name: "Add evidence" }));

    const form = within(screen.getByRole("form", { name: "Add evidence" }));

    await user.type(
      form.getByRole("textbox", { name: "What does it show?" }),
      "The rail says Live",
    );
    await user.type(form.getByRole("textbox", { name: "Notes" }), "Checked.");
    await user.click(form.getByRole("button", { name: "Add evidence" }));

    const entry = await screen.findByRole("article", {
      name: "The rail says Live",
    });

    expect(entry).toBeVisible();
    await waitFor(() => {
      expect(
        within(screen.getByRole("region", { name: /^Evidence/u })).getByRole(
          "button",
          { name: "Add evidence" },
        ),
      ).toHaveFocus();
    });
    expect(actions()).not.toContain("Add evidence");
  });

  it("opens Attachments for a chosen file and closes it when that is dismissed", async () => {
    const { user } = await openEmptyIssue();
    const add = row().getByRole("button", { name: "Add files" });

    add.focus();
    // The picker leaves focus on the button.
    fireEvent.change(screen.getByLabelText("Add files"), {
      target: { files: [new File(["PK"], "archive.zip")] },
    });

    const panel = within(
      await screen.findByRole("region", { name: "Attachments" }),
    );

    expect(panel.getByText(/^Issues take images, PDF/u)).toBeVisible();
    expect(panel.getByRole("button", { name: "Add files" })).toHaveFocus();
    expect(actions()).toStrictEqual(["Add description", "Add evidence"]);

    await user.click(
      panel.getByRole("button", { name: "Dismiss archive.zip" }),
    );
    expect(boxes()).toStrictEqual([]);
    expect(actions()).toContain("Add files");
  });

  it("opens and closes the removed files, with focus on their button", async () => {
    const { user } = await openEmptyIssue();

    await user.click(row().getByRole("button", { name: "Show removed files" }));

    const panel = within(screen.getByRole("region", { name: "Attachments" }));
    const hide = panel.getByRole("button", { name: "Hide removed files" });

    expect(hide).toHaveFocus();
    await expect(
      panel.findByText("No files have been removed."),
    ).resolves.toBeVisible();
    await user.click(hide);
    expect(
      row().getByRole("button", { name: "Show removed files" }),
    ).toHaveFocus();
    expect(boxes()).toStrictEqual([]);
  });

  it("closes a panel that a change by someone else empties, and opens it again", async () => {
    let items: readonly unknown[] = [];

    server.use(
      http.get(attachmentsRoute, () =>
        HttpResponse.json({ items, nextCursor: null }),
      ),
    );
    const { services } = await openEmptyIssue();

    const refresh = async () =>
      act(async () =>
        services.queryClient.invalidateQueries({
          queryKey: issueKeys.attachments(key),
          exact: true,
        }),
      );

    items = [
      {
        mediaId: "00000000-0000-4000-8000-0000000a0008",
        version: 1,
        kind: "file",
        fileName: "notes.md",
        contentType: "text/markdown",
        sizeBytes: 5,
        sha256: "0".repeat(64),
        url: "/api/v1/issues/attachments/00000000-0000-4000-8000-0000000a0008",
        expiresAt: null,
        publicFileId: "00000000-0000-4000-8000-0000000a0008",
        removal: "available",
      },
    ];
    await refresh();
    await screen.findByRole("region", { name: /^Attachments/u });
    expect(actions()).toStrictEqual(["Add description", "Add evidence"]);

    items = [];
    await refresh();
    await waitFor(() => {
      expect(boxes()).toStrictEqual([]);
    });
    expect(actions()).toContain("Add files");
  });
});

describe("files dropped on an issue without files", { timeout: 30_000 }, () => {
  it("takes them anywhere on the page and says so in the row", async () => {
    holdUploads();
    await openEmptyIssue();
    fireEvent.dragOver(document.body, dragOf(notes));
    expect(row().getByText("Drop to add the files.")).toBeVisible();
    fireEvent.dragLeave(document.body, { relatedTarget: null });
    expect(row().queryByText("Drop to add the files.")).toBeNull();

    fireEvent.dragOver(document.body, dragOf(notes));
    fireEvent.drop(document.body, dragOf(notes));
    await expect(
      screen.findByRole("progressbar", { name: "Adding notes.md" }),
    ).resolves.toBeInTheDocument();
  });

  it("leaves drops to the evidence form, and drags that start on the page alone", async () => {
    const { user } = await openEmptyIssue();

    await user.click(row().getByRole("button", { name: "Add evidence" }));

    const form = screen.getByRole("form", { name: "Add evidence" });

    const image = dragOf(
      new File(["image"], "result.png", { type: "image/png" }),
    );

    fireEvent.dragOver(form, image);
    expect(row().queryByText("Drop to add the files.")).toBeNull();
    fireEvent.drop(form, image);
    await expect(
      within(form).findByRole("list", { name: "Screenshots to add" }),
    ).resolves.toHaveTextContent("result.png");

    fireEvent.dragStart(document.body, image);
    expect(fireEvent.dragOver(document.body, image)).toBe(true);
    expect(fireEvent.drop(document.body, image)).toBe(true);
    fireEvent.dragEnd(document.body, image);
    expect(boxes()).toHaveLength(1);
  });

  it("does not add a file dropped while the drawer is open", async () => {
    const { user } = await openEmptyIssue();

    await user.click(row().getByRole("button", { name: "Add description" }));

    const drawer = await screen.findByRole("dialog", { name: "Edit issue" });

    await waitFor(() => {
      expect(drawer).toContainElement(
        document.activeElement as HTMLElement | null,
      );
    });
    expect(fireEvent.dragOver(drawer, dragOf(notes))).toBe(true);
    expect(fireEvent.drop(drawer, dragOf(notes))).toBe(true);
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(drawer).not.toBeInTheDocument();
    });
    expect(boxes()).toStrictEqual([]);
  });
});

describe("reads that have not found a part empty", { timeout: 30_000 }, () => {
  it("shows no row until both reads finish", async () => {
    const evidence = Promise.withResolvers<void>();

    onTestFinished(() => {
      evidence.resolve();
    });
    server.use(
      http.get(evidenceRoute, async () => {
        await evidence.promise;

        return HttpResponse.json({ items: [], nextCursor: null });
      }),
    );
    await openIssue();
    await waitFor(() => {
      expect(screen.queryByText("Loading attachments…")).toBeNull();
    });
    expect(screen.getByText("Loading evidence…")).toBeVisible();
    expect(actions()).toStrictEqual([]);

    evidence.resolve();
    await row().findByRole("button", { name: "Add description" });
    expect(actions()).toHaveLength(4);
    expect(screen.queryByText("Loading evidence…")).toBeNull();
  });

  it("keeps a failed read on the page and out of the row", async () => {
    server.use(
      http.get(evidenceRoute, () => new HttpResponse(null, { status: 403 })),
      http.get(attachmentsRoute, () => new HttpResponse(null, { status: 403 })),
    );
    await openIssue();

    const attachments = within(
      await screen.findByRole("region", { name: "Attachments" }, patient),
    );

    expect(
      within(screen.getByRole("region", { name: "Evidence" })).getByRole(
        "alert",
      ),
    ).toHaveTextContent("Not allowed");
    expect(attachments.getByText("Attachments did not load.")).toBeVisible();
    expect(attachments.getByRole("button", { name: "Retry" })).toBeVisible();
    expect(actions()).toStrictEqual(["Add description"]);
  });

  it("links #issue-evidence to the row while there is no evidence", async () => {
    await openIssue("admin", `/issues/${key}#issue-evidence`);
    await row().findByRole("button", { name: "Add evidence" }, patient);
    expect(document.querySelector("#issue-evidence")).toBe(
      screen.getByRole("group", { name: "Add to this issue" }),
    );
  });
});
