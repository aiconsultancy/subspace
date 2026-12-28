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
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

import type { IssueDetail } from "@/integrations/issues/types.ts";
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

/** The app refuses stray files from when its toasts are there. */
async function appRefusesFiles() {
  await screen.findByRole("region", { name: /^Notifications/u }, patient);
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
const more = new File(["more"], "more.md", { type: "text/markdown" });

/** Leaves every upload to the issue waiting for its reply. */
function holdUploads(route = attachmentsRoute) {
  const held = Promise.withResolvers<void>();

  onTestFinished(() => {
    held.resolve();
  });
  server.use(
    http.post(route, async () => {
      await held.promise;

      return HttpResponse.json({}, { status: 500 });
    }),
  );
}

const othersFile = {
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
};

/** Opens the empty issue; `change` is what someone else leaves it with. */
async function openWithOthers() {
  let items: readonly unknown[] = [];

  server.use(
    http.get(attachmentsRoute, () =>
      HttpResponse.json({ items, nextCursor: null }),
    ),
  );
  const opened = await openEmptyIssue();

  return {
    ...opened,
    change: async (files: readonly unknown[]) => {
      items = files;
      await act(async () =>
        opened.services.queryClient.invalidateQueries({
          queryKey: issueKeys.attachments(key),
          exact: true,
        }),
      );
    },
  };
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

  it("offers a description to an issue that has only a summary", async () => {
    const { services } = await openEmptyIssue();

    const issue = services.queryClient.getQueryData<IssueDetail>(
      issueKeys.detail(key),
    );

    act(() => {
      services.queryClient.setQueryData(issueKeys.detail(key), {
        ...issue,
        summary: "Shows if a page is live.",
      });
    });
    await expect(
      screen.findByRole("region", { name: "Description" }),
    ).resolves.toHaveTextContent("Shows if a page is live.");
    expect(actions()).toContain("Add description");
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

  it("opens the file picker", async () => {
    const { user } = await openEmptyIssue();
    const opened = vi.fn<() => void>();

    screen.getByLabelText("Add files").addEventListener("click", opened);
    await user.click(row().getByRole("button", { name: "Add files" }));
    expect(opened).toHaveBeenCalledTimes(1);
  });

  it("opens Attachments for a chosen file and closes it when that is dismissed", async () => {
    const { user } = await openEmptyIssue();
    const add = row().getByRole("button", { name: "Add files" });

    add.focus();
    // The picker takes focus from the window. The button stays the active element.
    fireEvent.blur(add);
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

  it("scrolls to the button that the person's own press moved", async () => {
    const { user } = await openEmptyIssue();
    const show = row().getByRole("button", { name: "Show removed files" });
    const focus = vi.spyOn(HTMLElement.prototype, "focus");

    await user.click(show);
    expect(
      screen.getByRole("button", { name: "Hide removed files" }),
    ).toHaveFocus();
    expect(focus).toHaveBeenLastCalledWith({ preventScroll: false });
  });

  it("scrolls to the button that a paste moved", async () => {
    holdUploads();
    await openEmptyIssue();
    row().getByRole("button", { name: "Add files" }).focus();

    const focus = vi.spyOn(HTMLElement.prototype, "focus");

    fireEvent.paste(document.body, {
      clipboardData: { files: [notes], types: ["Files"] },
    });
    await screen.findByRole("region", { name: "Attachments" });
    expect(focus).toHaveBeenLastCalledWith({ preventScroll: false });
  });

  it("points Attachments to Evidence only while Evidence shows", async () => {
    const { user } = await openEmptyIssue();

    await user.click(row().getByRole("button", { name: "Show removed files" }));

    const panel = within(screen.getByRole("region", { name: "Attachments" }));

    expect(panel.queryByText(/Evidence is kept apart, above/u)).toBeNull();
    await user.click(row().getByRole("button", { name: "Add evidence" }));
    expect(panel.getByText(/Evidence is kept apart, above/u)).toBeVisible();
  });

  it("closes a panel that a change by someone else empties, and opens it again", async () => {
    const { user, change } = await openWithOthers();

    // An earlier press of their own, which is over.
    await user.click(row().getByRole("button", { name: "Show removed files" }));
    await user.click(
      screen.getByRole("button", { name: "Hide removed files" }),
    );
    row().getByRole("button", { name: "Add files" }).focus();

    const focus = vi.spyOn(HTMLElement.prototype, "focus");

    await change([othersFile]);

    const panel = await screen.findByRole("region", { name: /^Attachments/u });

    expect(actions()).toStrictEqual(["Add description", "Add evidence"]);
    // Focus follows the button. The page stays where the reader has it.
    expect(
      within(panel).getByRole("button", { name: "Add files" }),
    ).toHaveFocus();
    expect(focus).toHaveBeenLastCalledWith({ preventScroll: true });

    await change([]);
    await waitFor(() => {
      expect(boxes()).toStrictEqual([]);
    });
    expect(actions()).toContain("Add files");
  });

  it("does not take the focus back to a button that the person left", async () => {
    const { user, change } = await openWithOthers();

    row().getByRole("button", { name: "Add files" }).focus();
    await user.click(document.body);
    expect(document.body).toHaveFocus();

    await change([othersFile]);
    await screen.findByRole("region", { name: /^Attachments/u });
    expect(document.body).toHaveFocus();
  });
});

describe("files dropped on an issue without files", { timeout: 30_000 }, () => {
  it("takes them on the row, which says so", async () => {
    holdUploads();
    await openEmptyIssue();

    const add = row().getByRole("button", { name: "Add files" });

    fireEvent.dragEnter(add, dragOf(notes));
    expect(row().getByText("Drop to add the files.")).toBeVisible();
    fireEvent.dragLeave(add, dragOf(notes));
    expect(row().queryByText("Drop to add the files.")).toBeNull();

    fireEvent.dragEnter(add, dragOf(notes));
    fireEvent.drop(add, dragOf(notes));
    await expect(
      screen.findByRole("progressbar", { name: "Adding notes.md" }),
    ).resolves.toBeInTheDocument();
    expect(row().queryByText("Drop to add the files.")).toBeNull();
  });

  // The browser opens a file if the page leaves its drop alone.
  it("refuses files dropped anywhere else on the page", async () => {
    await openEmptyIssue();
    await appRefusesFiles();

    const activity = screen.getByRole("region", { name: "Activity" });

    expect(fireEvent.dragEnter(activity, dragOf(notes))).toBe(false);
    expect(fireEvent.dragOver(activity, dragOf(notes))).toBe(false);
    expect(row().queryByText("Drop to add the files.")).toBeNull();
    expect(fireEvent.drop(activity, dragOf(notes))).toBe(false);
    expect(boxes()).toStrictEqual([]);
  });

  it("refuses files dropped while the Edit drawer covers the page", async () => {
    const { user } = await openEmptyIssue();
    const add = row().getByRole("button", { name: "Add files" });

    await appRefusesFiles();
    await user.click(screen.getByRole("button", { name: "Edit" }));

    const drawer = await screen.findByRole("dialog", { name: "Edit issue" });

    for (const place of [drawer, document.body, add]) {
      fireEvent.dragEnter(place, dragOf(notes));
      expect(fireEvent.drop(place, dragOf(notes))).toBe(false);
    }

    expect(screen.queryByText("notes.md")).toBeNull();
    expect(screen.queryByText("Drop to add the files.")).toBeNull();
  });

  it("still takes them on the row after the first opened Attachments", async () => {
    holdUploads();
    await openEmptyIssue();

    const place = row().getByRole("button", { name: "Add evidence" });

    fireEvent.drop(place, dragOf(notes));
    await screen.findByRole("region", { name: "Attachments" });
    fireEvent.dragEnter(place, dragOf(more));
    expect(screen.getAllByText("Drop to add the files.")).toHaveLength(1);
    fireEvent.drop(place, dragOf(more));
    await expect(
      screen.findByRole("progressbar", { name: "Adding more.md" }),
    ).resolves.toBeInTheDocument();
    expect(
      screen.getByRole("progressbar", { name: "Adding notes.md" }),
    ).toBeInTheDocument();
  });

  it("still takes them on the row when nothing else is missing", async () => {
    const route = "*/api/v1/issues/PLAT-31/attachments";

    holdUploads(route);
    server.use(
      http.get(route, () => HttpResponse.json({ items: [], nextCursor: null })),
    );
    await openIssue("admin", "/issues/PLAT-31");
    await waitFor(() => {
      expect(actions()).toStrictEqual(["Add files", "Show removed files"]);
    });

    const place = screen.getByRole("group", { name: "Add to this issue" });

    for (const file of [notes, more]) {
      fireEvent.drop(place, dragOf(file));
      await expect(
        screen.findByRole("progressbar", { name: `Adding ${file.name}` }),
      ).resolves.toBeInTheDocument();
      expect(place).toHaveTextContent(
        /^Files you drop here go to Attachments/u,
      );
    }
  });
});

/** Holds a list read; `release` answers it with nothing in it. */
function holdRead(route: string) {
  const held = Promise.withResolvers<void>();

  onTestFinished(() => {
    held.resolve();
  });
  server.use(
    http.get(route, async () => {
      await held.promise;

      return HttpResponse.json({ items: [], nextCursor: null });
    }),
  );

  return { release: held.resolve };
}

describe("reads that have not finished", { timeout: 30_000 }, () => {
  it("takes files dropped on the row while the files load", async () => {
    holdRead(attachmentsRoute);
    holdUploads();
    await openIssue();
    fireEvent.drop(screen.getByText("Loading attachments…"), dragOf(notes));
    await expect(
      screen.findByRole("progressbar", { name: "Adding notes.md" }),
    ).resolves.toBeInTheDocument();
  });

  it.each([
    {
      part: "evidence",
      route: evidenceRoute,
      ready: ["Add description", "Add files", "Show removed files"],
    },
    {
      part: "attachments",
      route: attachmentsRoute,
      ready: ["Add description", "Add evidence"],
    },
  ])(
    "holds back only the actions that need the $part read",
    async ({ part, route, ready }) => {
      const { release } = holdRead(route);

      await openIssue();
      await waitFor(() => {
        expect(actions()).toStrictEqual(ready);
      });
      expect(row().getByText(`Loading ${part}…`)).toBeVisible();
      expect(boxes()).toStrictEqual([]);

      release();
      await waitFor(() => {
        expect(actions()).toHaveLength(4);
      });
      expect(screen.queryByText(`Loading ${part}…`)).toBeNull();
    },
  );

  it("shows a viewer what is loading, and no actions", async () => {
    const { release } = holdRead(evidenceRoute);

    await openIssue("viewer");
    expect(screen.getByText("Loading evidence…")).toBeVisible();
    expect(
      screen.queryByRole("button", { name: /^Add (?:description|evidence)/u }),
    ).toBeNull();
    expect(
      screen.queryByRole("group", { name: "Add to this issue" }),
    ).toBeNull();

    release();
    await waitFor(() => {
      expect(screen.queryByText("Loading evidence…")).toBeNull();
    });
    expect(boxes()).toStrictEqual([]);
  });
});

describe("reads that failed", { timeout: 30_000 }, () => {
  it("takes files dropped on the row after the files did not load", async () => {
    server.use(
      http.get(attachmentsRoute, () => new HttpResponse(null, { status: 403 })),
    );
    holdUploads();
    await openIssue();
    await screen.findByText("Attachments did not load.", undefined, patient);
    fireEvent.drop(
      row().getByRole("button", { name: "Add description" }),
      dragOf(notes),
    );
    await expect(
      screen.findByRole("progressbar", { name: "Adding notes.md" }),
    ).resolves.toBeInTheDocument();
  });

  it("keeps the row, with one notice, when neither part can be read again", async () => {
    const { user, services } = await openEmptyIssue();
    const offered = actions();

    server.use(
      http.get(evidenceRoute, () => new HttpResponse(null, { status: 503 })),
      http.get(attachmentsRoute, () => new HttpResponse(null, { status: 503 })),
    );
    await act(async () => services.queryClient.invalidateQueries());

    await expect(
      screen.findByText(/the latest could not be read/u),
    ).resolves.toBeVisible();
    expect(actions()).toStrictEqual(offered);
    expect(boxes()).toStrictEqual([]);

    // The notice stays by the row while the form for a first entry is open.
    await user.click(row().getByRole("button", { name: "Add evidence" }));
    expect(screen.getByText(/the latest could not be read/u)).toBeVisible();
  });

  it.each([
    { part: "evidence", route: evidenceRoute },
    { part: "attachments", route: attachmentsRoute },
  ])(
    "tells a viewer that $part could not be read again, without an empty box",
    async ({ route }) => {
      const { services } = await openIssue("viewer");

      await waitFor(() => {
        expect(screen.queryByText(/^Loading/u)).toBeNull();
      });
      server.use(
        http.get(route, () => new HttpResponse(null, { status: 503 })),
      );
      await act(async () => services.queryClient.invalidateQueries());
      await expect(
        screen.findByText(/the latest could not be read/u),
      ).resolves.toBeVisible();
      expect(boxes()).toStrictEqual([]);
    },
  );

  it.each([
    {
      part: "Evidence",
      route: evidenceRoute,
      retry: /^(?:Retry|Try again)$/u,
      action: "Add evidence",
    },
    {
      part: "Attachments",
      route: attachmentsRoute,
      retry: "Retry",
      action: "Add files",
    },
  ])(
    "keeps the $part section while a failed first read is tried again",
    async ({ part, route, retry, action }) => {
      server.use(
        http.get(route, () => new HttpResponse(null, { status: 503 })),
      );
      const { user } = await openIssue();

      const section = await screen.findByRole(
        "region",
        { name: part },
        patient,
      );

      const button = await within(section).findByRole(
        "button",
        { name: retry },
        patient,
      );

      const { release } = holdRead(route);

      await user.click(button);
      await expect(
        within(screen.getByRole("region", { name: part })).findByText(
          `Loading ${part.toLowerCase()}…`,
        ),
      ).resolves.toBeVisible();

      release();
      await row().findByRole("button", { name: action });
      expect(boxes()).toStrictEqual([]);
    },
  );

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
});

/**
 * Jsdom lays nothing out: whatever changes in an element counts as its growth.
 * As in a browser, the first report waits for a frame, and frames for a tab
 * that is shown.
 */
function growthObserver(shown: Promise<void>) {
  return class {
    private readonly changes: MutationObserver;
    private readonly report: () => void;
    private isWatching = false;

    public constructor(report: () => void) {
      this.report = report;
      this.changes = new MutationObserver(report);
    }

    public observe(target: Element) {
      this.isWatching = true;
      void this.start(target);
    }

    public disconnect() {
      this.isWatching = false;
      this.changes.disconnect();
    }

    private async start(target: Element) {
      await shown;
      requestAnimationFrame(() => {
        if (!this.isWatching) return;

        this.report();
        this.changes.observe(target, { childList: true, subtree: true });
      });
    }
  };
}

describe("the link to evidence", { timeout: 30_000 }, () => {
  const link = `/issues/${key}#issue-evidence`;
  const documentsRoute = "*/api/v1/document-references/issue/:issue";

  /** Lists the IDs of what the page scrolls to, which jsdom does not do. */
  function watchScrolls(shown = Promise.resolve()) {
    const scrolled: string[] = [];

    Object.defineProperty(Element.prototype, "scrollIntoView", {
      configurable: true,
      value(this: Element) {
        scrolled.push(this.id);
      },
    });
    vi.stubGlobal("ResizeObserver", growthObserver(shown));
    onTestFinished(() => {
      Reflect.deleteProperty(Element.prototype, "scrollIntoView");
      vi.unstubAllGlobals();
    });

    return scrolled;
  }

  /** Waits until only this many reads have not finished. */
  async function readsLeft(
    services: { readonly queryClient: { isFetching: () => number } },
    count: number,
  ) {
    await waitFor(() => {
      expect(services.queryClient.isFetching()).toBe(count);
    }, patient);
  }

  it.each([
    { part: "the linked documents", route: documentsRoute },
    { part: "the evidence", route: evidenceRoute },
    { part: "the attachments", route: attachmentsRoute },
  ])(
    "scrolls on arrival and again once $part can be seen",
    async ({ route }) => {
      const { release } = holdRead(route);
      const scrolled = watchScrolls();
      const { services } = await openIssue("admin", link);

      await readsLeft(services, 1);

      const early = scrolled.length;

      expect(scrolled.at(-1)).toBe("issue-evidence");
      release();
      await waitFor(() => {
        expect(scrolled.slice(early)).toContain("issue-evidence");
      });
    },
  );

  it("scrolls in a tab that is first shown when everything has loaded", async () => {
    const tab = Promise.withResolvers<void>();
    const scrolled = watchScrolls(tab.promise);
    const { services } = await openIssue("admin", link);

    await readsLeft(services, 0);

    const early = scrolled.length;

    tab.resolve();
    await waitFor(() => {
      expect(scrolled.slice(early)).toContain("issue-evidence");
    });
  });

  it.each([
    { read: "was read", status: 200 },
    { read: "could not be read", status: 404 },
  ])(
    "leaves the page alone after Back, when a part that $read is read again",
    async ({ status }) => {
      let items: readonly unknown[] = [];

      server.use(
        http.get(attachmentsRoute, () =>
          HttpResponse.json({ items, nextCursor: null }),
        ),
        http.get(documentsRoute, () =>
          HttpResponse.json({ items: [], nextCursor: null }, { status }),
        ),
      );
      const scrolled = watchScrolls();
      const { router, services } = await openIssue("admin", link);

      await readsLeft(services, 0);
      await act(async () => router.navigate({ to: "/issues" }));

      const { queryClient } = services;
      const parts = { queryKey: issueKeys.details };

      // Out of date by now, so that Back reads every part again.
      await act(async () => queryClient.invalidateQueries(parts));
      act(() => {
        router.history.back();
      });
      await screen.findByRole("region", { name: "Activity" }, patient);
      await readsLeft(services, 0);

      const early = scrolled.length;

      // Someone else adds a file, so the page grows.
      items = [othersFile];
      await act(async () => queryClient.invalidateQueries(parts));
      await expect(
        screen.findByRole("region", { name: /^Attachments/u }, patient),
      ).resolves.toBeVisible();
      expect(scrolled).toHaveLength(early);
    },
  );

  it("leaves a reader whose click came alone where they are", async () => {
    const scrolled = watchScrolls();
    const { services } = await openIssue("admin", link);

    await readsLeft(services, 0);

    const early = scrolled.length;

    // As from a screen reader or a script: no pointer or key goes with it.
    act(() => {
      row().getByRole("button", { name: "Show removed files" }).click();
    });
    await expect(
      screen.findByRole("region", { name: /^Attachments/u }),
    ).resolves.toBeVisible();
    await readsLeft(services, 0);
    expect(scrolled.slice(early)).not.toContain("issue-evidence");
  });

  it.each([
    ["scrolled", () => fireEvent.wheel(document.body)],
    ["swiped", () => fireEvent.touchMove(document.body)],
    ["clicked", () => fireEvent.pointerDown(document.body)],
    ["typed", () => fireEvent.keyDown(document.body, { key: "End" })],
  ])("leaves a reader who has %s where they are", async (_moved, move) => {
    const { release } = holdRead(attachmentsRoute);
    const scrolled = watchScrolls();

    await openIssue("admin", link);
    await row().findByRole("button", { name: "Add evidence" }, patient);

    const early = scrolled.length;

    move();
    release();
    await row().findByRole("button", { name: "Add files" });
    expect(scrolled).toHaveLength(early);
  });

  it("links #issue-evidence to the row while there is no evidence", async () => {
    await openIssue("admin", link);
    await row().findByRole("button", { name: "Add evidence" }, patient);
    expect(document.querySelector("#issue-evidence")).toBe(
      screen.getByRole("group", { name: "Add to this issue" }),
    );
  });
});
