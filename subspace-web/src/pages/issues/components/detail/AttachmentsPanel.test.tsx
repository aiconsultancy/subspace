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
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { issueKeys } from "@/integrations/issues/keys.ts";
import { failNext } from "@/mocks/state.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

import type { Attachment } from "@/components/content/types.ts";
import type { Persona } from "@/mocks/state.ts";

async function attachmentsOf(key: string, persona: Persona = "admin") {
  const user = userEvent.setup();
  const rendered = await renderApp(`/issues/${key}`, { persona });

  await screen.findByRole("heading", { level: 1, name: key });

  // A list that fails is tried three times before the panel says so.
  const panel = await screen.findByRole(
    "region",
    { name: /^Attachments/u },
    { timeout: 10_000 },
  );

  return { user, panel, ...rendered };
}

/** PLAT-4 has no files, so the Add row has "Add files" and there is no panel yet. */
async function withoutFiles() {
  const user = userEvent.setup();
  const rendered = await renderApp("/issues/PLAT-4");

  await screen.findByRole("button", { name: "Add files" }, { timeout: 10_000 });
  expect(attachmentsPanel()).toBeNull();

  return { user, ...rendered };
}

function attachmentsPanel() {
  return screen.queryByRole("region", { name: /^Attachments/u });
}

/** Chooses files in the Add row; resolves with the panel that opens for them. */
async function addFiles(
  user: ReturnType<typeof userEvent.setup>,
  ...files: File[]
) {
  await user.upload(screen.getByLabelText("Add files"), files);

  return screen.findByRole("region", { name: /^Attachments/u });
}

function attachment(name: string, type: string): Attachment {
  const id = `00000000-0000-4000-8000-0000000a${String(name.length).padStart(4, "0")}`;

  return {
    mediaId: id,
    version: 1,
    kind: "file",
    fileName: name,
    contentType: type,
    sizeBytes: 5,
    sha256: "0".repeat(64),
    url: `/api/v1/issues/attachments/${id}`,
    expiresAt: null,
    publicFileId: id,
    removal: "available",
  };
}

/**
 * Takes uploads to PLAT-4 and lists what was sent. jsdom cannot hand a
 * File's bytes to the test server, so the test names the files it sends;
 * each upload waits until `release` when `hold` is set.
 */
function acceptUploads(
  files: readonly Attachment[],
  { hold = false }: { readonly hold?: boolean } = {},
) {
  const listed: Attachment[] = [];
  const { promise: held, resolve: release } = Promise.withResolvers<void>();

  onTestFinished(() => {
    release();
  });

  if (!hold) release();

  server.use(
    http.post("*/api/v1/issues/PLAT-4/attachments", async () => {
      const next = files[listed.length];

      await held;

      if (next === undefined) return HttpResponse.json({}, { status: 500 });

      listed.push(next);

      return HttpResponse.json(next, { status: 201 });
    }),
    http.get("*/api/v1/issues/PLAT-4/attachments", () =>
      HttpResponse.json({ items: listed, nextCursor: null }),
    ),
  );

  return { release };
}

/** Refuses the first upload to PLAT-4 with a 503 and takes the next as `added`. */
function failFirstUpload(added: Attachment) {
  let tries = 0;

  server.use(
    http.post("*/api/v1/issues/PLAT-4/attachments", () => {
      tries += 1;

      return tries === 1
        ? HttpResponse.json({}, { status: 503 })
        : HttpResponse.json(added, { status: 201 });
    }),
    http.get("*/api/v1/issues/PLAT-4/attachments", () =>
      HttpResponse.json({ items: tries > 1 ? [added] : [], nextCursor: null }),
    ),
  );
}

/** The list item a tile and anything under it sit in. */
function tileItem(tile: HTMLElement) {
  const item = tile.closest("li");

  if (item === null) throw new Error("The tile is not in a list item");

  return item;
}

function firstButton(name: string | RegExp) {
  const [button] = screen.getAllByRole("button", { name });

  if (button === undefined) throw new Error("There is no such button");

  return button;
}

function file(name: string, type = "") {
  return new File(["bytes"], name, { type });
}

/** Fail the request and its two automatic retries. */
function failAttachmentList(key: string) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    failNext({
      status: 503,
      path: `/issues/${key}/attachments`,
      method: "GET",
    });
  }
}

describe("reading issue attachments", () => {
  it("lets a viewer retry a failed list without offering edits", async () => {
    failAttachmentList("PLAT-31");
    const { user, panel } = await attachmentsOf("PLAT-31", "viewer");
    const retry = await within(panel).findByRole("button", { name: "Retry" });

    expect(within(panel).getByText("Attachments did not load.")).toBeVisible();
    expect(
      within(panel).queryByRole("button", { name: "Add files" }),
    ).toBeNull();
    await expect(axe(panel)).resolves.toHaveNoViolations();
    await user.click(retry);
    await within(panel).findByRole("button", { name: /^budget\.xlsx/u });
    expect(retry).not.toBeInTheDocument();
  });

  it("hides an empty viewer panel only after a successful retry", async () => {
    failAttachmentList("PLAT-4");
    const { user, panel, services } = await attachmentsOf("PLAT-4", "viewer");
    await user.click(
      await within(panel).findByRole("button", { name: "Retry" }),
    );

    await waitFor(() => {
      expect(panel).not.toBeInTheDocument();
    });
    expect(
      services.queryClient.getQueryData(issueKeys.attachments("PLAT-4")),
    ).toStrictEqual([]);
  });

  it.each(["admin", "viewer"] as const)(
    "keeps files and permissions through a failed refresh for %s",
    async (persona) => {
      const { user, panel, services } = await attachmentsOf("PLAT-31", persona);

      const fileButton = await within(panel).findByRole("button", {
        name: /^budget\.xlsx/u,
      });

      failAttachmentList("PLAT-31");
      await act(async () => {
        await services.queryClient.invalidateQueries({
          queryKey: issueKeys.attachments("PLAT-31"),
          exact: true,
        });
      });

      const retry = await within(panel).findByRole("button", { name: "Retry" });
      expect(fileButton).toBeVisible();
      const add = within(panel).queryByRole("button", { name: "Add files" });

      expect(add !== null).toBe(persona === "admin");
      expect(
        within(panel).getByText(/Showing what was last read/u),
      ).toBeVisible();
      await user.click(retry);
      await waitFor(() => {
        expect(retry).not.toBeInTheDocument();
      });
      expect(fileButton).toBeVisible();
    },
  );
});

/** The app refuses stray files from when its toasts are there. */
async function appRefusesFiles() {
  await screen.findByRole("region", { name: /^Notifications/u });
}

/** Waits for a list that did not load, then holds the next read of it. */
async function failedList(key: string, persona: Persona) {
  failAttachmentList(key);
  const opened = await attachmentsOf(key, persona);

  const retry = await within(opened.panel).findByRole("button", {
    name: "Retry",
  });

  const held = Promise.withResolvers<void>();

  onTestFinished(() => {
    held.resolve();
  });
  server.use(
    http.get(`*/api/v1/issues/${key}/attachments`, async () => {
      await held.promise;
    }),
  );

  return { ...opened, retry, release: held.resolve };
}

describe("focus after Retry", () => {
  it("stays on Retry while the files are read, then goes to the heading", async () => {
    const { user, panel, retry, release } = await failedList(
      "PLAT-31",
      "viewer",
    );

    await user.click(retry);
    await within(panel).findByText("Loading attachments…");
    expect(retry).toHaveFocus();
    expect(retry).toHaveAttribute("aria-disabled", "true");

    const focus = vi.spyOn(HTMLElement.prototype, "focus");

    release();
    await waitFor(() => {
      expect(within(panel).getByRole("heading")).toHaveFocus();
    });
    expect(retry).not.toBeInTheDocument();
    expect(focus).toHaveBeenLastCalledWith({ preventScroll: true });
  });

  it("goes to Add files in the Add row when there are no files", async () => {
    const { user, retry, release } = await failedList("PLAT-4", "admin");

    await user.click(retry);
    release();
    await waitFor(() => {
      expect(attachmentsPanel()).toBeNull();
    });
    expect(screen.getByRole("button", { name: "Add files" })).toHaveFocus();
  });

  it("goes to Activity for a viewer when there are no files", async () => {
    const { user, retry, release } = await failedList("PLAT-4", "viewer");

    await user.click(retry);
    release();
    await waitFor(() => {
      expect(attachmentsPanel()).toBeNull();
    });
    expect(screen.getByRole("heading", { name: "Activity" })).toHaveFocus();
  });

  it("stays with a person who has moved on", async () => {
    const { user, retry, release } = await failedList("PLAT-31", "viewer");

    await user.click(retry);
    await user.click(document.body);
    release();
    await waitFor(() => {
      expect(retry).not.toBeInTheDocument();
    });
    expect(document.body).toHaveFocus();
  });
});

describe("adding files to an issue", () => {
  it("offers Add files to editors, even before there are files", async () => {
    const { user, container } = await withoutFiles();

    await user.click(
      screen.getByRole("button", { name: "Show removed files" }),
    );

    const panel = await screen.findByRole("region", { name: "Attachments" });

    expect(
      within(panel).getByRole("button", { name: "Add files" }),
    ).toBeVisible();
    expect(
      within(panel).getByText(/Up to 9\.5 MB each: images, PDF, Word, Excel/u),
    ).toBeInTheDocument();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("shows each file's progress, then the file once it lands", async () => {
    const budget = attachment(
      "budget.xlsx",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );

    const { release } = acceptUploads([budget], { hold: true });
    const { user } = await withoutFiles();
    const panel = await addFiles(user, file("budget.xlsx"));

    await expect(
      within(panel).findByRole("progressbar", { name: "Adding budget.xlsx" }),
    ).resolves.toBeInTheDocument();

    release();

    await expect(
      within(panel).findByRole("button", { name: /^budget\.xlsx/u }),
    ).resolves.toHaveAttribute("aria-haspopup", "dialog");
    expect(within(panel).queryByRole("progressbar")).not.toBeInTheDocument();
  });

  it("offers Retry when sending fails, and the file lands on a second try", async () => {
    failFirstUpload(attachment("notes.md", "text/markdown"));

    const { user } = await withoutFiles();
    const panel = await addFiles(user, file("notes.md"));

    await user.click(
      await within(panel).findByRole("button", { name: "Retry notes.md" }),
    );

    await expect(
      within(panel).findByRole("button", { name: /^notes\.md/u }),
    ).resolves.toHaveAttribute("aria-haspopup", "dialog");
  });

  it("says why a file is refused, before or after sending, until dismissed", async () => {
    server.use(
      http.post("*/api/v1/issues/PLAT-4/attachments", () =>
        HttpResponse.json(
          {
            type: "about:blank",
            title: "Bad request",
            status: 400,
            detail: "The file does not match its name and media type.",
          },
          {
            status: 400,
            headers: { "Content-Type": "application/problem+json" },
          },
        ),
      ),
    );

    const { user } = await withoutFiles();

    const panel = await addFiles(
      user,
      file("archive.zip"),
      file("renamed.pdf"),
    );

    const uploads = within(panel).getByRole("list", {
      name: "Files being added",
    });

    expect(
      within(uploads).getByText(/^Issues take images, PDF, Word, Excel/u),
    ).toBeVisible();
    await expect(
      within(uploads).findByText(
        "The file does not match its name and media type.",
      ),
    ).resolves.toBeVisible();

    await user.click(
      within(uploads).getByRole("button", { name: "Dismiss archive.zip" }),
    );
    expect(within(uploads).queryByText("archive.zip")).not.toBeInTheDocument();
  });

  it("takes dropped files and a pasted screenshot, but not a paste into a field", async () => {
    acceptUploads([attachment("notes.md", "text/markdown")], { hold: true });

    const { user } = await withoutFiles();
    const panel = await addFiles(user, file("refused.zip"));
    const zone = within(panel).getByText(/Or drop files here/u);

    const dropped = {
      dataTransfer: { files: [file("notes.md")], types: ["Files"] },
    };

    fireEvent.dragEnter(zone, dropped);
    expect(within(panel).getByText("Drop to add the files.")).toBeVisible();
    fireEvent.drop(zone, dropped);

    await expect(
      within(panel).findByRole("progressbar", { name: "Adding notes.md" }),
    ).resolves.toBeInTheDocument();

    fireEvent.paste(screen.getByRole("textbox", { name: /comment/iu }), {
      clipboardData: { files: [file("image.png", "image/png")] },
    });
    expect(
      within(panel).queryByRole("progressbar", { name: /screenshot/u }),
    ).not.toBeInTheDocument();

    fireEvent.paste(document.body, {
      clipboardData: { files: [file("image.png", "image/png")] },
    });
    await expect(
      within(panel).findByRole("progressbar", {
        name: /^Adding screenshot-\d{4}-\d{2}-\d{2}-\d{6}\.png$/u,
      }),
    ).resolves.toBeInTheDocument();
  });

  it("offers viewers the files only", async () => {
    const { panel } = await attachmentsOf("PLAT-31", "viewer");

    await within(panel).findByRole("button", { name: /^budget\.xlsx/u });
    expect(
      within(panel).queryByRole("button", { name: "Add files" }),
    ).not.toBeInTheDocument();
    expect(
      within(panel).queryByRole("button", { name: /^Remove/u }),
    ).not.toBeInTheDocument();
  });

  it("uploads nothing a viewer drops or pastes", async () => {
    const { panel, services } = await attachmentsOf("PLAT-31", "viewer");

    const tile = await within(panel).findByRole("button", {
      name: /^budget\.xlsx/u,
    });

    const asked: string[] = [];

    server.use(
      http.all("*/api/v1/issues/PLAT-31/attachments", ({ request }) => {
        asked.push(request.method);
      }),
    );

    const files = { files: [file("notes.md")], types: ["Files"] };

    fireEvent.dragEnter(tile, { dataTransfer: files });
    // The browser would open the file if the page left the drop alone.
    expect(fireEvent.drop(tile, { dataTransfer: files })).toBe(false);
    fireEvent.paste(document.body, { clipboardData: files });

    // Reading the list again takes as long as an upload would to be sent.
    await act(async () =>
      services.queryClient.invalidateQueries({
        queryKey: issueKeys.attachments("PLAT-31"),
        exact: true,
      }),
    );
    expect(asked).toStrictEqual(["GET"]);
  });

  it("does not take a paste while a confirmation is open", async () => {
    const { user, panel } = await attachmentsOf("PLAT-31");

    await user.click(await screen.findByRole("button", { name: "Remove" }));

    const paste = {
      clipboardData: { files: [file("late.md")], types: ["Files"] },
    };

    fireEvent.paste(screen.getByRole("alertdialog"), paste);
    // A click beside the confirmation leaves focus on the page.
    fireEvent.paste(document.body, paste);
    expect(within(panel).queryByText("late.md")).toBeNull();
    expect(screen.queryByRole("progressbar", { name: /^Adding/u })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.paste(document.body, paste);
    await expect(
      within(panel).findByRole("list", { name: "Files being added" }),
    ).resolves.toHaveTextContent("late.md");
  });

  it.each([
    { cover: "a confirmation", button: "Remove", role: "alertdialog" },
    { cover: "the file viewer", button: /^budget\.xlsx/u, role: "dialog" },
    { cover: "the Edit drawer", button: "Edit", role: "dialog" },
  ])("takes no files while $cover is open", async ({ button, role }) => {
    const { user, panel } = await attachmentsOf("PLAT-31");
    const tile = { name: /^budget\.xlsx/u };

    await within(panel).findByRole("button", tile);

    await appRefusesFiles();
    await user.click(firstButton(button));

    const files = { files: [file("late.md")], types: ["Files"] };

    // Nothing in the dialog has focus after a click beside its content.
    for (const place of [await screen.findByRole(role), document.body]) {
      expect(fireEvent.drop(place, { dataTransfer: files })).toBe(false);
      fireEvent.paste(place, { clipboardData: files });
    }

    expect(within(panel).queryByText("late.md")).toBeNull();
  });

  it("takes one drop after another, wherever Add files is", async () => {
    const names = ["one.md", "two.md", "three.md"];

    acceptUploads(names.map((name) => attachment(name, "text/markdown")));
    await withoutFiles();

    const drop = async (name: string) => {
      fireEvent.drop(screen.getByRole("button", { name: "Add files" }), {
        dataTransfer: { files: [file(name)], types: ["Files"] },
      });
      await screen.findByRole("button", { name: new RegExp(`^${name}`, "u") });
    };

    await drop("one.md");
    await drop("two.md");
    await drop("three.md");
    expect(
      within(screen.getByRole("list", { name: "Attachments" })).getAllByRole(
        "listitem",
      ),
    ).toHaveLength(names.length);
  });

  it("adds a page paste to Attachments when the evidence editor is closed", async () => {
    const name = "page-paste.png";

    acceptUploads([attachment(name, "image/png")]);

    const { user } = await withoutFiles();

    fireEvent.paste(document.body, {
      clipboardData: { files: [file(name, "image/png")], types: ["Files"] },
    });

    await expect(
      screen.findByRole("button", { name: /^page-paste\.png/u }),
    ).resolves.toBeVisible();

    await user.click(screen.getByRole("button", { name: "Add evidence" }));

    const evidence = within(
      screen.getByRole("region", { name: /^Evidence\s*0$/u }),
    );

    expect(
      evidence.queryByRole("list", { name: "Screenshots to add" }),
    ).not.toBeInTheDocument();
  });
});

describe("removing files from an issue", () => {
  it("ignores an attachment removal that finishes after the session resets", async () => {
    const { user, panel, services } = await attachmentsOf("PLAT-31");
    const response = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();

    onTestFinished(() => {
      response.resolve();
    });
    server.use(
      http.post("*/api/v1/issues/attachments/:id/remove", async () => {
        started.resolve();
        await response.promise;

        return HttpResponse.json(
          attachment("budget.xlsx", "application/octet-stream"),
        );
      }),
    );
    await user.click(
      await within(panel).findByRole("button", { name: "Remove budget.xlsx" }),
    );
    await started.promise;

    const [removal] = services.queryClient.getMutationCache().getAll();

    await act(async () => {
      services.sessionResets.run();
      response.resolve();
    });
    await waitFor(() => {
      expect(removal?.state.status).toBe("success");
    });
    expect(screen.queryByText("budget.xlsx removed.")).not.toBeInTheDocument();
  });

  it("says why a file a comment links to stays, in place of Remove", async () => {
    const { panel } = await attachmentsOf("PLAT-31");

    const tile = await within(panel).findByRole("button", {
      name: /^dashboard-mock-up\.png/u,
    });

    const item = tileItem(tile);

    expect(
      within(item).getByText("Linked from the issue, a comment or a document"),
    ).toBeVisible();
    expect(
      within(item).queryByRole("button", { name: /^Remove/u }),
    ).not.toBeInTheDocument();
  });

  it("removes a file, and Undo puts it back", async () => {
    const { user, panel } = await attachmentsOf("PLAT-31");

    const tile = () =>
      within(panel).queryByRole("button", { name: /^budget\.xlsx/u });

    await user.click(
      await within(panel).findByRole("button", { name: "Remove budget.xlsx" }),
    );

    // A toast is in the page, hidden, just before it shows.
    await waitFor(() => {
      expect(screen.getByText("budget.xlsx removed.")).toBeVisible();
    });
    await waitFor(() => {
      expect(tile()).not.toBeInTheDocument();
    });

    // A pointer press on a toast captures the pointer, which jsdom lacks.
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));

    await waitFor(() => {
      expect(screen.getByText("budget.xlsx is back.")).toBeVisible();
    });
    await waitFor(() => {
      expect(tile()).toBeInTheDocument();
    });
  });

  it("lists removed files to restore", async () => {
    const { user, panel } = await attachmentsOf("PLAT-31");

    await user.click(
      await within(panel).findByRole("button", { name: "Remove build.log" }),
    );
    await user.click(
      within(panel).getByRole("button", { name: "Show removed files" }),
    );

    const removed = await within(panel).findByRole("list", {
      name: "Removed files",
    });

    await user.click(
      within(removed).getByRole("button", { name: "Restore build.log" }),
    );

    await expect(
      within(panel).findByText("No files have been removed."),
    ).resolves.toBeVisible();
    expect(
      within(panel).getByRole("button", { name: /^build\.log/u }),
    ).toBeInTheDocument();
  });
});
