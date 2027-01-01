import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";

import { ConfirmDialog } from "@/components/patterns/ConfirmDialog.tsx";
import { loseAnswer } from "@/test/issues.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

import type { Attachment } from "@/components/content/types.ts";

/** The key the mock gives the next PLAT issue. */
const newKey = "PLAT-42";

const names = ["first.md", "second.md"];

function attachment(index: number): Attachment {
  const id = `00000000-0000-4000-8000-00000000f00${String(index)}`;

  return {
    mediaId: id,
    version: 1,
    kind: "file",
    fileName: names[index] ?? "file.md",
    contentType: "text/markdown",
    sizeBytes: 5,
    sha256: "0".repeat(64),
    url: `/api/v1/issues/attachments/${id}`,
    expiresAt: null,
    publicFileId: id,
    removal: "available",
  };
}

/**
 * Takes uploads to the new issue and lists them, refusing the requests
 * whose numbers (from 1) are in `failing`, once each. jsdom cannot hand a
 * File's bytes to the test server, so the listed files are named in the
 * order they land.
 */
function acceptUploads(failing: readonly number[] = []) {
  const listed: Attachment[] = [];
  const posted = vi.fn<() => void>();
  const refusals = new Set(failing);
  let requests = 0;

  server.use(
    http.post(`*/api/v1/issues/${newKey}/attachments`, () => {
      requests += 1;
      posted();

      if (refusals.delete(requests))
        return HttpResponse.json(
          { title: "Unavailable", status: 503 },
          {
            status: 503,
            headers: { "Content-Type": "application/problem+json" },
          },
        );

      const added = attachment(listed.length);

      listed.push(added);

      return HttpResponse.json(added, { status: 201 });
    }),
    http.get(`*/api/v1/issues/${newKey}/attachments`, () =>
      HttpResponse.json({ items: listed, nextCursor: null }),
    ),
  );

  return { posted };
}

function file(name: string, type = "") {
  return new File(["bytes"], name, { type });
}

async function openDrawer() {
  const user = userEvent.setup();
  const rendered = await renderApp("/issues?project=PLAT");

  await screen.findByText("Live updates for the web app");
  await user.click(screen.getByRole("button", { name: "New issue" }));

  const drawer = await screen.findByRole("dialog", { name: "New issue" });

  return { user, drawer, ...rendered };
}

/** Fills the required fields, so the form could be sent. */
async function fillIn(
  user: ReturnType<typeof userEvent.setup>,
  drawer: HTMLElement,
) {
  await user.click(within(drawer).getByRole("textbox", { name: "Title" }));
  await user.paste("Show who is typing");
  await user.click(within(drawer).getByRole("textbox", { name: "Summary" }));
  await user.paste("People can't tell a reply is coming. Show who is typing.");
}

/** Fills the required fields and creates the issue. */
async function create(
  user: ReturnType<typeof userEvent.setup>,
  drawer: HTMLElement,
) {
  await fillIn(user, drawer);
  await user.click(
    within(drawer).getByRole("button", { name: "Create issue" }),
  );
}

/** Holds the next create until `refuse` is called, then answers 503. */
function holdCreateThenRefuse() {
  const { promise, resolve } = Promise.withResolvers<undefined>();

  server.use(
    http.post(
      "*/api/v1/issues",
      async () => {
        await promise;

        return HttpResponse.json({}, { status: 503 });
      },
      { once: true },
    ),
  );

  return {
    refuse: () => {
      resolve(undefined);
    },
  };
}

/** Counts requests to create an issue, letting each through. */
function countCreates() {
  const creates = vi.fn<() => void>();

  server.use(
    http.post("*/api/v1/issues", () => {
      creates();
    }),
  );

  return creates;
}

async function attachmentsPanel() {
  await screen.findByRole("heading", { level: 1, name: newKey });

  return screen.findByRole("region", { name: /^Attachments/u });
}

describe("files on a new issue", () => {
  it("creates the issue with its files, which land on its page", async () => {
    const { posted } = acceptUploads();
    const { user, drawer } = await openDrawer();

    await user.upload(within(drawer).getByLabelText("Add files"), [
      file("first.md"),
      file("second.md"),
    ]);
    expect(
      within(drawer).getByRole("list", { name: "Files to add" }),
    ).toHaveTextContent(/first\.md.*second\.md/u);
    await create(user, drawer);

    const panel = await attachmentsPanel();

    await expect(
      within(panel).findByRole("button", { name: /^second\.md/u }),
    ).resolves.toBeInTheDocument();
    expect(posted).toHaveBeenCalledTimes(2);
  });

  it("sends the files after one create whose answer was lost", async () => {
    const { posted } = acceptUploads();
    const { user, drawer } = await openDrawer();
    const creates = loseAnswer("post", newKey, 1);

    await user.upload(
      within(drawer).getByLabelText("Add files"),
      file("first.md"),
    );
    await create(user, drawer);

    const panel = await attachmentsPanel();

    await within(panel).findByRole("button", { name: /^first\.md/u });
    expect(posted).toHaveBeenCalledTimes(1);
    expect(creates).toHaveLength(1);
  });

  it("says why a file will not be added, and sends only the others", async () => {
    const { posted } = acceptUploads();
    const { user, drawer } = await openDrawer();

    await user.upload(within(drawer).getByLabelText("Add files"), [
      file("archive.zip"),
      file("first.md"),
    ]);
    expect(
      within(drawer).getByText(/^Issues take images, PDF, Word, Excel/u),
    ).toBeVisible();

    await create(user, drawer);

    const panel = await attachmentsPanel();

    await within(panel).findByRole("button", { name: /^first\.md/u });
    expect(posted).toHaveBeenCalledTimes(1);
  });

  it("takes a chosen file out before the issue is created", async () => {
    const { posted } = acceptUploads();
    const { user, drawer } = await openDrawer();

    await user.upload(within(drawer).getByLabelText("Add files"), [
      file("first.md"),
      file("second.md"),
    ]);
    await user.click(
      within(drawer).getByRole("button", { name: "Remove second.md" }),
    );
    expect(
      within(drawer).getByRole("list", { name: "Files to add" }),
    ).not.toHaveTextContent("second.md");

    await create(user, drawer);
    await attachmentsPanel();
    await waitFor(() => {
      expect(posted).toHaveBeenCalledTimes(1);
    });
  });

  it("creates the issue when a file fails, and offers Retry on its page", async () => {
    acceptUploads([2]);

    const { user, drawer } = await openDrawer();

    await user.upload(within(drawer).getByLabelText("Add files"), [
      file("first.md"),
      file("second.md"),
    ]);
    await create(user, drawer);

    const panel = await attachmentsPanel();
    const retry = await within(panel).findByRole("button", { name: /^Retry / });

    expect(
      within(panel).getByText(/^Subspace is briefly unavailable/u),
    ).toBeVisible();
    await user.click(retry);
    await expect(
      within(panel).findByRole("button", { name: /^second\.md/u }),
    ).resolves.toBeInTheDocument();
  });

  it("takes a screenshot pasted in the drawer, but not one pasted into a field", async () => {
    const { drawer } = await openDrawer();

    const screenshot = {
      clipboardData: { files: [file("image.png", "image/png")] },
    };

    fireEvent.paste(
      within(drawer).getByRole("textbox", { name: "Title" }),
      screenshot,
    );
    expect(
      within(drawer).queryByRole("list", { name: "Files to add" }),
    ).not.toBeInTheDocument();

    fireEvent.paste(
      within(drawer).getByRole("heading", { name: "Files" }),
      screenshot,
    );
    expect(
      within(drawer).getByRole("list", { name: "Files to add" }),
    ).toHaveTextContent(/screenshot-\d{4}-\d{2}-\d{2}-\d{6}\.png/u);
  });

  it("takes a paste sent to the document while a drawer button has focus", async () => {
    const { drawer } = await openDrawer();
    const form = within(drawer);
    const addFiles = form.getByRole("button", { name: "Add files" });

    addFiles.focus();
    expect(addFiles).toHaveFocus();

    fireEvent.paste(document, {
      clipboardData: {
        files: [file("dialog-paste.png", "image/png")],
        types: ["Files"],
      },
    });
    expect(form.getByRole("list", { name: "Files to add" })).toHaveTextContent(
      "dialog-paste.png",
    );
  });

  it("does not take a paste meant for a confirmation above the drawer", async () => {
    const { drawer } = await openDrawer();

    const paste = {
      clipboardData: { files: [file("late.md")], types: ["Files"] },
    };

    const { unmount } = render(
      <ConfirmDialog
        open
        question="Leave this page?"
        description="What you entered is lost."
        cancel="Keep editing"
        confirm="Leave"
        onCancel={vi.fn<() => void>()}
        onConfirm={vi.fn<() => void>()}
      />,
    );

    fireEvent.paste(screen.getByRole("alertdialog"), paste);
    fireEvent.paste(
      within(drawer).getByRole("heading", { name: "Files", hidden: true }),
      paste,
    );
    unmount();
    expect(
      within(drawer).queryByRole("list", { name: "Files to add" }),
    ).not.toBeInTheDocument();
  });

  it("does not create the issue when Add files or Remove is pressed", async () => {
    const creates = countCreates();
    const { user, drawer } = await openDrawer();

    await fillIn(user, drawer);
    await user.click(within(drawer).getByRole("button", { name: "Add files" }));
    await user.upload(within(drawer).getByLabelText("Add files"), [
      file("first.md"),
      file("archive.zip"),
    ]);
    await user.click(
      within(drawer).getByRole("button", { name: "Remove first.md" }),
    );
    await user.click(
      within(drawer).getByRole("button", { name: "Dismiss archive.zip" }),
    );

    expect(
      within(drawer).getByRole("button", { name: "Create issue" }),
    ).toBeEnabled();
    expect(creates).not.toHaveBeenCalled();
  });

  it("locks the files while the issue is created, and frees them if it fails", async () => {
    const held = holdCreateThenRefuse();
    const { user, drawer } = await openDrawer();
    const late = { files: [file("second.md")], types: ["Files"] };

    await user.upload(
      within(drawer).getByLabelText("Add files"),
      file("first.md"),
    );
    await create(user, drawer);
    expect(
      within(drawer).getByRole("button", { name: "Remove first.md" }),
    ).toBeDisabled();

    const heading = within(drawer).getByRole("heading", { name: "Files" });

    fireEvent.drop(heading, { dataTransfer: late });
    fireEvent.paste(heading, { clipboardData: late });
    expect(
      within(drawer).getByRole("list", { name: "Files to add" }),
    ).toHaveTextContent(/^first\.md[^.]*$/u);

    held.refuse();
    await expect(
      within(drawer).findByRole("alert"),
    ).resolves.toBeInTheDocument();
    expect(
      within(drawer).getByRole("button", { name: "Remove first.md" }),
    ).toBeEnabled();
  });

  it("asks before discarding a draft with files chosen", async () => {
    const { user, drawer } = await openDrawer();

    await user.upload(
      within(drawer).getByLabelText("Add files"),
      file("first.md"),
    );
    await user.click(within(drawer).getByRole("button", { name: "Cancel" }));

    expect(within(drawer).getByRole("alert")).toHaveTextContent(
      "Discard this issue? What you entered is lost.",
    );
    await expect(axe(drawer)).resolves.toHaveNoViolations();
  });
});
