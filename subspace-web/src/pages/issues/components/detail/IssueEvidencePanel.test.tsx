import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it, onTestFinished } from "vitest";

import { issueKeys } from "@/integrations/issues/keys.ts";
import { issueEvidenceEntry } from "@/mocks/fixtures/issues-evidence.ts";
import { send } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

const listRoute = `*/api/v1/issues/${issueEvidenceEntry.issueId}/evidence`;
const seededTitle = issueEvidenceEntry.title;
const seededPullRequestUrl = issueEvidenceEntry.pullRequestUrl;
const panelName = /^Evidence/u;
const initialLoad = { timeout: 10_000 };

const attachmentsHint =
  "Working files stay here. Evidence is kept apart, above.";

const [seededImage] = issueEvidenceEntry.media;

if (seededImage === undefined) throw new Error("Missing screenshot fixture.");

if (seededPullRequestUrl === null)
  throw new Error("Missing pull request fixture.");

async function openIssue(
  key = "PLAT-31",
  persona: "admin" | "viewer" = "admin",
) {
  const user = userEvent.setup();
  const rendered = await renderApp(`/issues/${key}`, { persona });

  await screen.findByRole("region", { name: "Activity" }, initialLoad);

  return { user, ...rendered };
}

async function evidencePanel() {
  return within(
    await screen.findByRole(
      "region",
      { name: /^Evidence\s*\d+$/u },
      initialLoad,
    ),
  );
}

function properties() {
  return within(screen.getByRole("complementary", { name: "Properties" }));
}

async function openAddForm(user: ReturnType<typeof userEvent.setup>) {
  // In the Add row without evidence, and in the panel with some.
  await user.click(
    await screen.findByRole("button", { name: "Add evidence" }, initialLoad),
  );

  const panel = await evidencePanel();

  return within(panel.getByRole("form", { name: "Add evidence" }));
}

function mockScreenshotUpload() {
  const created = {
    ...issueEvidenceEntry,
    id: "00000000-0000-4000-8000-000000000398",
    title: "Staged screenshot",
    media: [],
  };

  const image = {
    id: "00000000-0000-4000-8000-000000000399",
    url: `/api/v1/issues/${created.issueId}/evidence/${created.id}/images/00000000-0000-4000-8000-000000000399`,
    fileName: "result.png",
    contentType: "image/png",
    sizeBytes: 10,
    sha256: "-",
  };

  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  let saved = false;
  let attempts = 0;
  let published = false;

  onTestFinished(() => {
    release();
  });
  server.use(
    http.get(listRoute, () =>
      HttpResponse.json({
        items: saved
          ? [
              {
                ...created,
                media: published ? [image] : [],
                mediaRevision: published ? 1 : 0,
              },
            ]
          : [],
        nextCursor: null,
      }),
    ),
    http.post(listRoute, () => {
      saved = true;

      return HttpResponse.json(created, { status: 201 });
    }),
    http.post(`${listRoute}/${created.id}/images`, async () => {
      attempts += 1;

      await held;

      if (!saved || attempts === 1)
        return HttpResponse.json({}, { status: 503 });

      published = true;

      return HttpResponse.json(
        { ...image, media: [image], mediaRevision: 1 },
        { status: 201 },
      );
    }),
  );

  return { created, image, release, attempts: () => attempts };
}

async function expectHidden(
  key: string,
  persona: "admin" | "viewer",
  status: "success" | "error",
) {
  const { services, container } = await openIssue(key, persona);

  await waitFor(() => {
    const evidence = services.queryClient.getQueryCache().findAll({
      queryKey: issueKeys.details,
      predicate: (query) => query.queryKey[3] === "evidence",
    });

    expect(evidence.map((query) => query.state.status)).toStrictEqual([status]);
  });
  expect(
    screen.queryByRole("region", { name: panelName }),
  ).not.toBeInTheDocument();
  await expect(axe(container)).resolves.toHaveNoViolations();
}

describe("the issue evidence panel", { timeout: 30_000 }, () => {
  it("shows a zero count and a way to add evidence on an empty issue", async () => {
    const { container } = await openIssue("PLAT-4");

    await expect(
      screen.findByRole("button", { name: "Add evidence" }, initialLoad),
    ).resolves.toBeVisible();
    expect(
      screen.queryByRole("region", { name: panelName }),
    ).not.toBeInTheDocument();
    expect(properties().getByRole("link", { name: "0 items" })).toBeVisible();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("shows read-only evidence with author, date, pull request, commit and Markdown", async () => {
    const { container } = await openIssue("PLAT-31", "viewer");
    const panel = await evidencePanel();
    const entry = within(panel.getByRole("article", { name: seededTitle }));

    expect(panel.getByRole("article", { name: seededTitle })).toHaveTextContent(
      /Perseus \(agent\).*2 Dec 2026.*6dc8ea1/u,
    );
    await expect(
      entry.findByRole("link", { name: "marsh/tracker#42" }),
    ).resolves.toHaveAttribute("href", seededPullRequestUrl);
    expect(entry.getByText("state change").tagName).toBe("STRONG");
    expect(
      panel.queryByRole("button", { name: /^(Add evidence|Edit|Remove)/u }),
    ).not.toBeInTheDocument();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("refuses a non-image and requires a note or screenshot", async () => {
    const { user, container } = await openIssue();
    const form = await openAddForm(user);

    await user.type(
      form.getByRole("textbox", { name: "What does it show?" }),
      "The timeline refreshes",
    );
    await user.upload(
      form.getByLabelText("Add screenshots"),
      new File(["notes"], "notes.md"),
    );
    expect(
      form.getByText("Choose a PNG, JPEG, GIF or WebP screenshot."),
    ).toBeVisible();

    await user.click(form.getByRole("button", { name: "Add evidence" }));
    expect(
      form.getByText("Add a note or at least one screenshot."),
    ).toBeVisible();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("saves a note and a linked pull request", async () => {
    const { user } = await openIssue();
    const form = await openAddForm(user);

    await user.type(
      form.getByRole("textbox", { name: "What does it show?" }),
      "The timeline refreshes",
    );
    await user.type(
      form.getByRole("textbox", { name: "Notes" }),
      "Verified with **two tabs**.",
    );
    await form.findByRole("option", { name: "marsh/tracker#42 · merged" });
    await user.selectOptions(
      form.getByRole("combobox", { name: "Pull request" }),
      seededPullRequestUrl,
    );
    await user.click(form.getByRole("button", { name: "Add evidence" }));

    const panel = await evidencePanel();

    const entry = within(
      await panel.findByRole("article", { name: "The timeline refreshes" }),
    );

    expect(entry.getByText("two tabs").tagName).toBe("STRONG");
    expect(entry.getByRole("link", { name: "marsh/tracker#42" })).toBeVisible();
    expect(
      entry.queryByRole("list", { name: "Screenshots" }),
    ).not.toBeInTheDocument();
    expect(properties().getByRole("link", { name: "2 items" })).toBeVisible();
    await expect(screen.findByText("added evidence")).resolves.toBeVisible();
  });

  it("stages dropped screenshots and files-only pastes from fields in the form or from the page", async () => {
    const { user } = await openIssue();
    const form = await openAddForm(user);
    const zone = form.getByText(/PNG, JPEG, GIF or WebP, up to 10 MB each/u);

    const drop = {
      dataTransfer: {
        files: [new File(["sample"], "dropped.png")],
        types: ["Files"],
      },
    };

    fireEvent.dragEnter(zone, drop);
    expect(form.getByText("Drop to add the files.")).toBeVisible();
    fireEvent.drop(zone, drop);
    const notes = form.getByRole("textbox", { name: "Notes" });

    await user.click(notes);
    fireEvent.paste(notes, {
      clipboardData: {
        files: [new File(["sample"], "image.png")],
        types: ["Files"],
      },
    });

    notes.blur();
    fireEvent.paste(document.body, {
      clipboardData: {
        files: [new File(["sample"], "from-page.png")],
        types: ["Files"],
      },
    });

    const staged = within(
      form.getByRole("list", { name: "Screenshots to add" }),
    );

    expect(
      staged.getByRole("button", { name: "Remove dropped.png" }),
    ).toBeVisible();
    expect(
      staged.getByRole("button", { name: /^Remove screenshot-/u }),
    ).toBeVisible();
    expect(
      staged.getByRole("button", { name: "Remove from-page.png" }),
    ).toBeVisible();
    expect(
      within(screen.getByRole("region", { name: /^Attachments/u })).queryByRole(
        "list",
        { name: "Files being added" },
      ),
    ).not.toBeInTheDocument();
  });

  it("leaves files-only pastes in the comment composer and mixed pastes in the evidence form", async () => {
    const { user } = await openIssue();
    const form = await openAddForm(user);

    const comment = await screen.findByRole("textbox", {
      name: "Add a comment",
    });

    const notes = form.getByRole("textbox", { name: "Notes" });
    const files = [new File(["sample"], "from-clipboard.png")];

    await user.click(comment);
    expect(
      fireEvent.paste(comment, { clipboardData: { files, types: ["Files"] } }),
    ).toBe(true);

    await user.click(notes);
    expect(
      fireEvent.paste(notes, {
        clipboardData: { files, types: ["text/plain", "Files"] },
      }),
    ).toBe(true);

    expect(
      form.queryByRole("list", { name: "Screenshots to add" }),
    ).not.toBeInTheDocument();
  });

  it("counts ready, sending and failed screenshots towards the same entry's limit", async () => {
    const ready = Array.from({ length: 9 }, (_, index) => ({
      ...seededImage,
      id: `ready-${index}`,
      fileName: `ready-${index}.png`,
      url: seededImage.url.replace(seededImage.id, `ready-${index}`),
    }));

    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    const waits = [undefined, held];

    onTestFinished(() => {
      release();
    });
    server.use(
      http.get(listRoute, () =>
        HttpResponse.json({
          items: [{ ...issueEvidenceEntry, media: ready }],
          nextCursor: null,
        }),
      ),
      http.post(`${listRoute}/${issueEvidenceEntry.id}/images`, async () => {
        await waits.shift();

        return new HttpResponse(null, { status: 503 });
      }),
    );

    const { user } = await openIssue();
    const panel = await evidencePanel();
    const entry = within(panel.getByRole("article", { name: seededTitle }));
    const screenshot = (name: string) => new File(["sample"], name);

    await user.click(entry.getByRole("button", { name: "Edit" }));

    const firstEdit = within(
      entry.getByRole("form", { name: "Edit evidence" }),
    );

    await user.upload(firstEdit.getByLabelText("Add screenshots"), [
      screenshot("first-upload.png"),
      screenshot("second-upload.png"),
    ]);
    await user.click(firstEdit.getByRole("button", { name: "Save" }));
    await expect(
      entry.findByRole("button", { name: /^Retry /u }),
    ).resolves.toBeVisible();
    expect(entry.getByRole("progressbar", { name: /^Adding /u })).toBeVisible();

    await user.click(entry.getByRole("button", { name: "Edit" }));

    const secondEdit = within(
      entry.getByRole("form", { name: "Edit evidence" }),
    );

    await user.upload(secondEdit.getByLabelText("Add screenshots"), [
      screenshot("last-slot.png"),
      screenshot("over-limit.png"),
    ]);

    const staged = within(
      secondEdit.getByRole("list", { name: "Screenshots to add" }),
    );

    expect(
      staged.getByRole("button", { name: "Remove last-slot.png" }),
    ).toBeVisible();
    expect(
      staged.getByRole("button", { name: "Dismiss over-limit.png" }),
    ).toBeVisible();
    expect(
      staged.getByText("An evidence entry can have at most 12 screenshots."),
    ).toBeVisible();
  });

  it("shows the upload on the saved entry, then keeps a failure there for Retry", async () => {
    const { created, image, release, attempts } = mockScreenshotUpload();
    const { user, container } = await openIssue();
    const form = await openAddForm(user);

    await user.type(
      form.getByRole("textbox", { name: "What does it show?" }),
      created.title,
    );
    await user.upload(
      form.getByLabelText("Add screenshots"),
      new File(["sample"], image.fileName),
    );
    await user.click(form.getByRole("button", { name: "Add evidence" }));

    const entry = within(
      await screen.findByRole("article", { name: created.title }),
    );

    await expect(
      entry.findByRole("progressbar", { name: "Adding result.png" }),
    ).resolves.toBeVisible();
    release();

    const retry = await entry.findByRole("button", {
      name: "Retry result.png",
    });

    await expect(axe(container)).resolves.toHaveNoViolations();
    await user.click(retry);
    await expect(
      entry.findByRole("button", { name: /^result\.png/u }),
    ).resolves.toHaveAttribute("aria-haspopup", "dialog");
    expect(attempts()).toBe(2);
  });

  it("keeps a stale edit and applies only edited fields after an explicit second save", async () => {
    const { user } = await openIssue();
    const panel = await evidencePanel();
    const entry = within(panel.getByRole("article", { name: seededTitle }));

    await user.click(entry.getByRole("button", { name: "Edit" }));

    const form = within(entry.getByRole("form", { name: "Edit evidence" }));
    const notes = form.getByRole("textbox", { name: "Notes" });

    await user.clear(notes);
    await user.type(notes, "My new note.");
    await send("PATCH", `/issues/PLAT-31/evidence/${issueEvidenceEntry.id}`, {
      version: 1,
      title: "Another editor’s title",
    });
    await user.click(form.getByRole("button", { name: "Save" }));

    await expect(form.findByRole("alert")).resolves.toHaveTextContent(
      "Your changes are kept",
    );
    expect(notes).toHaveValue("My new note.");
    expect(
      form.getByRole("textbox", { name: "What does it show?" }),
    ).toHaveValue("Another editor’s title");

    await user.click(form.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(
        panel.getByRole("article", { name: "Another editor’s title" }),
      ).toHaveTextContent("My new note.");
    });
    expect(
      panel.queryByRole("form", { name: "Edit evidence" }),
    ).not.toBeInTheDocument();
    await expect(screen.findAllByText("edited evidence")).resolves.toHaveLength(
      2,
    );
  });

  it("confirms screenshot removal, focuses the next Remove button and updates Activity", async () => {
    const { user } = await openIssue();
    const panel = await evidencePanel();
    const entry = within(panel.getByRole("article", { name: seededTitle }));

    const remove = entry.getByRole("button", {
      name: "Remove live-update-before.png",
    });

    await user.click(remove);

    const dialog = within(
      screen.getByRole("alertdialog", { name: "Remove screenshot?" }),
    );

    await user.click(dialog.getByRole("button", { name: "Cancel" }));
    await waitFor(() => {
      expect(remove).toHaveFocus();
    });
    await user.click(remove);
    await user.click(
      within(
        screen.getByRole("alertdialog", { name: "Remove screenshot?" }),
      ).getByRole("button", { name: "Remove screenshot" }),
    );
    await waitFor(() => {
      expect(
        entry.queryByRole("button", { name: /^live-update-before\.png/u }),
      ).not.toBeInTheDocument();
    });
    expect(
      entry.getByRole("button", { name: /^live-update-after\.png/u }),
    ).toBeVisible();
    await expect(
      screen.findByText("removed an evidence screenshot"),
    ).resolves.toBeVisible();
    await waitFor(() => {
      expect(
        entry.getByRole("button", { name: "Remove live-update-after.png" }),
      ).toHaveFocus();
    });

    await user.keyboard("{Enter}");
    await user.click(
      within(
        screen.getByRole("alertdialog", { name: "Remove screenshot?" }),
      ).getByRole("button", { name: "Remove screenshot" }),
    );
    await waitFor(() => {
      expect(entry.getByRole("button", { name: "Edit" })).toHaveFocus();
    });
  });

  it("shows the destination of a URL outside the issue's linked pull requests", async () => {
    const url = "https://example.com/acme/shop/pull/12";

    server.use(
      http.get(listRoute, () =>
        HttpResponse.json({
          items: [{ ...issueEvidenceEntry, pullRequestUrl: url }],
          nextCursor: null,
        }),
      ),
    );
    await openIssue();
    const panel = await evidencePanel();

    expect(
      panel.getByRole("link", { name: "example.com/acme/shop/pull/12" }),
    ).toHaveAttribute("href", url);
  });

  it("asks before permanently removing the entry", async () => {
    const { user } = await openIssue();
    const panel = await evidencePanel();
    const entry = within(panel.getByRole("article", { name: seededTitle }));

    const remove = entry.getByRole("button", { name: /^Remove$/u });

    await user.click(remove);

    const dialog = screen.getByRole("alertdialog", {
      name: "Remove evidence?",
    });

    await expect(axe(dialog)).resolves.toHaveNoViolations();
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(entry.getByRole("heading", { name: seededTitle })).toBeVisible();

    await user.click(remove);
    await user.click(
      within(
        screen.getByRole("alertdialog", { name: "Remove evidence?" }),
      ).getByRole("button", { name: "Remove evidence" }),
    );
    await waitFor(() => {
      expect(
        screen.queryByRole("region", { name: panelName }),
      ).not.toBeInTheDocument();
    });
    expect(properties().getByRole("link", { name: "0 items" })).toBeVisible();
    await expect(screen.findByText("removed evidence")).resolves.toBeVisible();
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Add evidence" }),
      ).toHaveFocus();
    });
  });

  it("keeps evidence screenshots and attachments in their own galleries", async () => {
    await openIssue();
    const panel = await evidencePanel();

    const attachments = within(
      await screen.findByRole("region", { name: /^Attachments/u }),
    );

    const screenshot = /^live-update-before\.png/u;
    const attachment = /^dashboard-mock-up\.png/u;

    expect(attachments.getByText(attachmentsHint)).toBeVisible();
    expect(panel.getByRole("button", { name: screenshot })).toBeVisible();
    expect(
      attachments.queryByRole("button", { name: screenshot }),
    ).not.toBeInTheDocument();
    await expect(
      attachments.findByRole("button", { name: attachment }),
    ).resolves.toBeVisible();
    expect(
      panel.queryByRole("button", { name: attachment }),
    ).not.toBeInTheDocument();
  });

  it("hides the empty panel for a viewer and shows the zero count", async () => {
    await expectHidden("PLAT-4", "viewer", "success");
    expect(properties().getByText("0 items")).toBeVisible();
  });

  it("hides the panel and count when the evidence endpoint is absent", async () => {
    server.use(
      http.get(listRoute, () => new HttpResponse(null, { status: 404 })),
    );
    await expectHidden("PLAT-31", "admin", "error");
    expect(properties().queryByText("Evidence")).not.toBeInTheDocument();
    expect(screen.queryByText(attachmentsHint)).not.toBeInTheDocument();
  });

  it.each([
    [403, "Not allowed"],
    [405, "This evidence did not load"],
    [500, "This evidence did not load"],
    [501, "This evidence did not load"],
  ])(
    "lets an editor retry an evidence load that returned %i",
    async (status, heading) => {
      server.use(http.get(listRoute, () => new HttpResponse(null, { status })));
      const { user } = await openIssue();

      const panel = within(
        await screen.findByRole("region", { name: "Evidence" }, initialLoad),
      );

      await expect(panel.findByRole("alert")).resolves.toHaveTextContent(
        heading,
      );
      expect(
        panel.queryByRole("button", { name: "Add evidence" }),
      ).not.toBeInTheDocument();
      expect(properties().queryByText("Evidence")).not.toBeInTheDocument();
      server.use(
        http.get(listRoute, () =>
          HttpResponse.json({ items: [issueEvidenceEntry], nextCursor: null }),
        ),
      );

      await user.click(panel.getByRole("button", { name: "Try again" }));
      expect(
        (await evidencePanel()).getByRole("article", { name: seededTitle }),
      ).toBeVisible();
    },
  );

  it("places Evidence between Parent and Completed", async () => {
    await openIssue("PLAT-2");
    await evidencePanel();

    const labels = properties()
      .getAllByRole("term")
      .map((label) => label.textContent);

    expect(labels.indexOf("Evidence")).toBe(labels.indexOf("Parent") + 1);
    expect(labels.indexOf("Completed")).toBeGreaterThan(
      labels.indexOf("Evidence"),
    );
  });
});
