import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { issueKeys } from "@/integrations/issues/keys.ts";
import { pageCap } from "@/lib/api/pages.ts";
import { issueEvidenceEntry } from "@/mocks/fixtures/issues-evidence.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

import type { IssueEvidence } from "@/integrations/issues/types.ts";

const key = "PLAT-31";
const listRoute = "*/api/v1/issues/PLAT-31/evidence";
const entryRoute = `${listRoute}/${issueEvidenceEntry.id}`;
const queryKey = issueKeys.issueEvidence(key);
const [seededImage, seededNeighbour] = issueEvidenceEntry.media;

if (seededImage === undefined || seededNeighbour === undefined)
  throw new Error("Missing screenshot fixture.");

const image = seededImage;
const neighbour = seededNeighbour;
const imageName = image.fileName;
const imageRemoval = `${entryRoute}/images/${image.id}/remove`;

const withoutImage = {
  ...issueEvidenceEntry,
  media: issueEvidenceEntry.media.slice(1),
};

function evidenceList(...items: IssueEvidence[]) {
  return HttpResponse.json({ items, nextCursor: null });
}

function screenshot(name: string) {
  return new File(["sample"], name, { type: "image/png" });
}

async function openIssue() {
  const { services } = await renderApp(`/issues/${key}`);

  const article = await screen.findByRole(
    "article",
    {
      name: issueEvidenceEntry.title,
    },
    { timeout: 4000 },
  );

  return {
    user: userEvent.setup(),
    article,
    queryClient: services.queryClient,
  };
}

async function openEdit({
  article,
  user,
}: Awaited<ReturnType<typeof openIssue>>) {
  await user.click(within(article).getByRole("button", { name: "Edit" }));

  return within(article).getByRole("form", { name: "Edit evidence" });
}

async function remove(
  { article, user }: Awaited<ReturnType<typeof openIssue>>,
  kind: "entry" | "screenshot",
) {
  const label = kind === "entry" ? "Remove evidence" : "Remove screenshot";

  await user.click(
    within(article).getByRole("button", {
      name: kind === "entry" ? "Remove" : `Remove ${imageName}`,
    }),
  );
  await user.click(
    within(screen.getByRole("alertdialog", { name: `${label}?` })).getByRole(
      "button",
      { name: label },
    ),
  );
}

type OpenIssue = Awaited<ReturnType<typeof openIssue>>;

async function editNote(issue: OpenIssue) {
  const form = within(await openEdit(issue));

  await issue.user.type(
    form.getByRole("textbox", { name: "Notes" }),
    "My draft.",
  );
  await issue.user.click(form.getByRole("button", { name: "Save" }));
}

async function expectSaveBlocked(form: HTMLElement, message: string) {
  await waitFor(() => {
    expect(within(form).getByRole("alert")).toHaveTextContent(message);
    expect(within(form).getByRole("button", { name: "Save" })).toBeDisabled();
  });
}

function failListReads() {
  server.use(
    http.get(listRoute, () => new HttpResponse(null, { status: 503 })),
  );
}

async function expectFailedRefresh() {
  await expect(
    screen.findByText(/the latest could not be read/u),
  ).resolves.toBeVisible();
}

async function openCapacityTest() {
  const ready = Array.from({ length: 11 }, (_, index) => ({
    ...image,
    id: `ready-${index}`,
    fileName: `ready-${index}.png`,
    url: image.url.replace(image.id, `ready-${index}`),
  }));

  let current = { ...issueEvidenceEntry, media: ready.slice(1) };

  const upload = vi.fn<() => Response>(
    () => new HttpResponse(null, { status: 503 }),
  );

  server.use(
    http.get(listRoute, () => evidenceList(current)),
    http.post(`${entryRoute}/images`, upload),
  );
  const issue = await openIssue();
  const form = within(await openEdit(issue));

  await issue.user.upload(form.getByLabelText("Add screenshots"), [
    screenshot("first-staged.png"),
    screenshot("second-staged.png"),
  ]);

  return {
    issue,
    form,
    ready,
    upload,
    change: (entry: IssueEvidence) => {
      current = entry;
    },
  };
}

async function expectCapacityProblem(form: ReturnType<typeof within>) {
  await expect(form.findByRole("alert")).resolves.toHaveTextContent(
    "Only 1 screenshot place is left.",
  );
  expect(
    form.getByRole("button", { name: "Remove first-staged.png" }),
  ).toBeVisible();
  expect(
    form.getByRole("button", { name: "Remove second-staged.png" }),
  ).toBeVisible();
}

describe("evidence writes", { timeout: 15_000 }, () => {
  it.each([
    {
      label: "Remove screenshot",
      openerName: `Remove ${imageName}`,
      route: imageRemoval,
      dismiss: "Escape",
      keys: "{Escape}",
      response: HttpResponse.json(
        { detail: "You cannot remove this screenshot." },
        { status: 403 },
      ),
      notice: "You cannot remove this screenshot.",
      entryVisible: true,
    },
    {
      label: "Remove evidence",
      openerName: "Remove",
      route: `${entryRoute}/remove`,
      dismiss: "Cancel",
      keys: "{Shift>}{Tab}{/Shift}{Enter}",
      response: HttpResponse.json(issueEvidenceEntry),
      notice: /the latest could not be read/u,
      entryVisible: false,
    },
  ])(
    "returns focus once when $dismiss closes a pending $label dialog",
    async ({
      label,
      openerName,
      route,
      keys,
      response,
      notice,
      entryVisible,
    }) => {
      const { article, user } = await openIssue();
      const release = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();

      const opener = within(article).getByRole("button", {
        name: openerName,
      });

      onTestFinished(() => {
        release.resolve();
      });
      server.use(
        http.post(route, async () => {
          started.resolve();
          await release.promise;

          return response;
        }),
      );
      await user.click(opener);

      const dialog = screen.getByRole("alertdialog", {
        name: `${label}?`,
      });

      const confirm = within(dialog).getByRole("button", { name: label });

      await user.click(confirm);
      await started.promise;
      expect(confirm).toHaveAttribute("aria-disabled", "true");
      const restored = vi.fn<() => void>();
      opener.addEventListener("focus", restored);

      await user.keyboard(keys);
      await waitFor(() => {
        expect(dialog).not.toBeInTheDocument();
        expect(opener).toHaveFocus();
      });

      const heading = screen.getByRole("heading", {
        name: /^Evidence/u,
        level: 3,
      });

      heading.focus();

      failListReads();
      release.resolve();
      await screen.findByText(notice);

      expect(article.isConnected).toBe(entryVisible);
      expect(heading).toHaveFocus();
      expect(restored).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps a successful upload visible when the list refresh fails", async () => {
    const issue = await openIssue();
    const form = await openEdit(issue);

    const added = {
      ...image,
      id: "00000000-0000-4000-8000-000000000398",
      url: image.url.replace(image.id, "00000000-0000-4000-8000-000000000398"),
      fileName: "uploaded.png",
    };

    server.use(
      http.post(`${entryRoute}/images`, () =>
        HttpResponse.json(added, { status: 201 }),
      ),
    );
    failListReads();
    await issue.user.upload(
      within(form).getByLabelText("Add screenshots"),
      screenshot(added.fileName),
    );
    await issue.user.click(within(form).getByRole("button", { name: "Save" }));

    await expectFailedRefresh();
    expect(
      within(issue.article).getByRole("button", { name: /^uploaded\.png/u }),
    ).toBeVisible();
    expect(
      within(issue.article).queryByRole("progressbar"),
    ).not.toBeInTheDocument();
  });

  it("keeps both screenshots when uploads settle across a successful and a failed refresh", async () => {
    const refreshed = Promise.withResolvers<void>();
    const secondResponse = Promise.withResolvers<void>();
    const first = { ...image, fileName: "first-upload.png" };
    const second = { ...neighbour, fileName: "second-upload.png" };

    onTestFinished(() => {
      secondResponse.resolve();
    });
    server.use(
      http.get(listRoute, () =>
        evidenceList({ ...issueEvidenceEntry, media: [] }),
      ),
      http.post(
        `${entryRoute}/images`,
        () => {
          server.use(
            http.get(listRoute, () => {
              refreshed.resolve();

              return evidenceList({ ...issueEvidenceEntry, media: [first] });
            }),
          );

          return HttpResponse.json(first, { status: 201 });
        },
        { once: true },
      ),
      http.post(`${entryRoute}/images`, async () => {
        await secondResponse.promise;

        return HttpResponse.json(second, { status: 201 });
      }),
    );

    const issue = await openIssue();
    const form = within(await openEdit(issue));
    const entry = within(issue.article);

    await issue.user.upload(form.getByLabelText("Add screenshots"), [
      screenshot(first.fileName),
      screenshot(second.fileName),
    ]);
    await issue.user.click(form.getByRole("button", { name: "Save" }));
    await refreshed.promise;
    await waitFor(() => {
      expect(issue.queryClient.getQueryState(queryKey)?.fetchStatus).toBe(
        "idle",
      );
    });
    failListReads();
    secondResponse.resolve();

    await expectFailedRefresh();
    expect(
      entry.getByRole("button", { name: /^first-upload\.png/u }),
    ).toBeVisible();
    expect(
      entry.getByRole("button", { name: /^second-upload\.png/u }),
    ).toBeVisible();
  });

  it("adds an orphaned draft and its staged screenshot as new evidence", async () => {
    const issue = await openIssue();
    const form = within(await openEdit(issue));

    const created = {
      ...issueEvidenceEntry,
      id: "00000000-0000-4000-8000-000000000398",
      title: "Recovered evidence",
      note: "Keep these notes.",
      media: [],
    };

    const added = {
      ...image,
      fileName: "staged.png",
      url: image.url.replace(issueEvidenceEntry.id, created.id),
    };

    let remote: IssueEvidence[] = [];

    const patch = vi.fn<() => Response>(
      () => new HttpResponse(null, { status: 404 }),
    );

    const create = async ({ request }: { request: Request }) => {
      const { title, note, pullRequestUrl, commitSha } = created;
      await expect(request.json()).resolves.toStrictEqual({
        title,
        note,
        pullRequestUrl,
        commitSha,
      });
      remote = [created];

      return HttpResponse.json(created, { status: 201 });
    };

    await issue.user.clear(
      form.getByRole("textbox", { name: "What does it show?" }),
    );
    await issue.user.type(
      form.getByRole("textbox", { name: "What does it show?" }),
      created.title,
    );
    await issue.user.clear(form.getByRole("textbox", { name: "Notes" }));
    await issue.user.type(
      form.getByRole("textbox", { name: "Notes" }),
      created.note,
    );
    await issue.user.upload(
      form.getByLabelText("Add screenshots"),
      screenshot(added.fileName),
    );
    server.use(
      http.get(listRoute, () => evidenceList(...remote)),
      http.patch(entryRoute, patch),
      http.post(listRoute, create),
      http.post(`${listRoute}/${created.id}/images`, () => {
        remote = [{ ...created, media: [added] }];

        return HttpResponse.json(added, { status: 201 });
      }),
    );
    await act(async () => issue.queryClient.invalidateQueries({ queryKey }));

    const orphan = await screen.findByRole("article", {
      name: `${issueEvidenceEntry.title} (removed)`,
    });

    expect(within(orphan).getByRole("alert")).toHaveTextContent(
      "This evidence was removed. Add it as new evidence to keep your notes and screenshots.",
    );
    expect(
      form.queryByRole("button", { name: "Save" }),
    ).not.toBeInTheDocument();
    await form.findByRole("button", { name: "Remove staged.png" });
    await issue.user.click(
      form.getByRole("button", { name: "Add as new evidence" }),
    );

    const newEntry = within(
      await screen.findByRole("article", { name: created.title }),
    );

    await expect(
      newEntry.findByRole("button", { name: /^staged\.png/u }),
    ).resolves.toBeVisible();
    expect(orphan).not.toBeInTheDocument();
    expect(patch).not.toHaveBeenCalled();
  });

  it("offers the same recovery when the entry disappears after a successful edit", async () => {
    const issue = await openIssue();
    const form = within(await openEdit(issue));

    const upload = vi.fn<() => Response>(() =>
      HttpResponse.json(image, { status: 201 }),
    );

    server.use(
      http.patch(entryRoute, () => {
        server.use(http.get(listRoute, () => evidenceList()));

        return HttpResponse.json({
          ...issueEvidenceEntry,
          note: "Saved note.",
          version: 2,
        });
      }),
      http.post(`${entryRoute}/images`, upload),
    );

    const notes = form.getByRole("textbox", { name: "Notes" });
    await issue.user.clear(notes);
    await issue.user.type(notes, "Saved note.");
    await issue.user.upload(
      form.getByLabelText("Add screenshots"),
      screenshot("staged.png"),
    );
    await issue.user.click(form.getByRole("button", { name: "Save" }));

    await expect(form.findByRole("alert")).resolves.toHaveTextContent(
      "This evidence was removed.",
    );
    expect(notes).toHaveValue("Saved note.");
    expect(
      form.getByRole("button", { name: "Remove staged.png" }),
    ).toBeVisible();
    expect(
      form.getByRole("button", { name: "Add as new evidence" }),
    ).toBeEnabled();
    expect(upload).not.toHaveBeenCalled();
  });

  it("keeps editing and uploading to the original entry when a capped read omits it", async () => {
    const issue = await openIssue();
    const form = within(await openEdit(issue));

    const cappedRead = vi.fn<({ request }: { request: Request }) => Response>(
      ({ request }) => {
        const page = Number(new URL(request.url).searchParams.get("cursor"));

        return HttpResponse.json({
          items: [
            {
              ...issueEvidenceEntry,
              id: `check-${page}`,
              title: `Other check ${page}`,
              media: [],
            },
          ],
          nextCursor: String(page + 1),
        });
      },
    );

    const patch = vi.fn<() => Response>(() =>
      HttpResponse.json({ ...issueEvidenceEntry, version: 2 }),
    );

    const upload = vi.fn<() => Response>(() =>
      HttpResponse.json({ ...image, fileName: "staged.png" }, { status: 201 }),
    );

    server.use(
      http.get(listRoute, cappedRead),
      http.patch(entryRoute, patch),
      http.post(`${entryRoute}/images`, upload),
    );
    await act(async () => issue.queryClient.invalidateQueries({ queryKey }));
    await screen.findByRole("article", { name: "Other check 0" });
    expect(cappedRead).toHaveBeenCalledTimes(pageCap);
    expect(issue.article).toHaveAccessibleName(issueEvidenceEntry.title);
    expect(form.queryByRole("alert")).not.toBeInTheDocument();

    await issue.user.type(
      form.getByRole("textbox", { name: "Notes" }),
      "My draft.",
    );
    await issue.user.upload(
      form.getByLabelText("Add screenshots"),
      screenshot("staged.png"),
    );
    await issue.user.click(form.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(upload).toHaveBeenCalledTimes(1);
    });
    expect(patch).toHaveBeenCalledTimes(1);
    expect(issue.article).not.toBeInTheDocument();
  });

  it("keeps a successful edit visible when the list refresh fails", async () => {
    const issue = await openIssue();
    const form = await openEdit(issue);
    const title = "Revised evidence";

    server.use(
      http.patch(entryRoute, () =>
        HttpResponse.json({ ...withoutImage, title, version: 2 }),
      ),
    );
    failListReads();

    const input = within(form).getByRole("textbox", {
      name: "What does it show?",
    });

    await issue.user.clear(input);
    await issue.user.type(input, title);
    await issue.user.click(within(form).getByRole("button", { name: "Save" }));

    await expectFailedRefresh();
    expect(screen.getByRole("article", { name: title })).toBeVisible();
    expect(
      within(issue.article).queryByRole("button", {
        name: `Remove ${imageName}`,
      }),
    ).not.toBeInTheDocument();
  });

  it("keeps a screenshot removed by a refresh while an edit is in flight", async () => {
    const issue = await openIssue();
    const saving = Promise.withResolvers<void>();
    const response = Promise.withResolvers<void>();
    const saved = { ...issueEvidenceEntry, note: "A new note.", version: 2 };

    onTestFinished(() => {
      response.resolve();
    });
    server.use(
      http.patch(entryRoute, async () => {
        saving.resolve();
        await response.promise;

        return HttpResponse.json(saved);
      }),
      http.get(listRoute, () => evidenceList(withoutImage)),
    );

    await editNote(issue);
    await saving.promise;
    await act(async () => issue.queryClient.invalidateQueries({ queryKey }));
    failListReads();
    response.resolve();

    await expectFailedRefresh();
    expect(issue.queryClient.getQueryData(queryKey)).toStrictEqual({
      items: [{ ...saved, media: withoutImage.media }],
      more: false,
    });
  });

  it.each([
    {
      kind: "entry",
      route: `${entryRoute}/remove`,
      result: [],
      response: { ...issueEvidenceEntry, media: [] },
      label: "Remove evidence?",
      focus: "Add evidence",
    },
    {
      kind: "screenshot",
      route: imageRemoval,
      result: [withoutImage],
      response: withoutImage,
      label: "Remove screenshot?",
      focus: `Remove ${neighbour.fileName}`,
    },
  ] as const)(
    "closes the $kind confirmation and restores focus while evidence refreshes",
    async ({ kind, route, result, response, label, focus }) => {
      const issue = await openIssue();
      const refreshing = Promise.withResolvers<void>();
      const listResponse = Promise.withResolvers<void>();

      onTestFinished(() => {
        listResponse.resolve();
      });
      server.use(
        http.post(route, () => HttpResponse.json(response)),
        http.get(listRoute, async () => {
          refreshing.resolve();
          await listResponse.promise;

          return new HttpResponse(null, { status: 503 });
        }),
      );
      await remove(issue, kind);
      await refreshing.promise;

      await waitFor(() => {
        expect(
          screen.queryByRole("alertdialog", { name: label }),
        ).not.toBeInTheDocument();
        expect(screen.getByRole("button", { name: focus })).toHaveFocus();
      });
      listResponse.resolve();
      await expectFailedRefresh();
      expect(issue.queryClient.getQueryData(queryKey)).toStrictEqual({
        items: result,
        more: false,
      });
    },
  );

  it("removes the selected entry and focuses its next neighbour with an orphaned row above it", async () => {
    const selected = {
      ...issueEvidenceEntry,
      id: "00000000-0000-4000-8000-000000000397",
      title: "Selected check",
      media: [],
    };

    const next = {
      ...issueEvidenceEntry,
      id: "00000000-0000-4000-8000-000000000399",
      title: "Another check",
      media: [],
    };

    let items = [issueEvidenceEntry, selected, next];

    const removal = vi.fn<() => Response>(() => {
      items = [next];

      return HttpResponse.json(selected);
    });

    server.use(
      http.get(listRoute, () => evidenceList(...items)),
      http.post(`${listRoute}/${selected.id}/remove`, removal),
    );

    const issue = await openIssue();
    const nextEntry = screen.getByRole("article", { name: next.title });

    const form = within(await openEdit(issue));
    items = [selected, next];
    await act(async () => issue.queryClient.invalidateQueries({ queryKey }));
    await form.findByRole("button", { name: "Add as new evidence" });
    expect(screen.getByRole("button", { name: "Add evidence" })).toBeDisabled();
    const selectedEntry = screen.getByRole("article", { name: selected.title });
    await remove({ ...issue, article: selectedEntry }, "entry");

    await waitFor(() => {
      expect(
        within(nextEntry).getByRole("heading", { name: next.title }),
      ).toHaveFocus();
    });
    expect(removal).toHaveBeenCalledTimes(1);
    expect(selectedEntry).not.toBeInTheDocument();

    await issue.user.click(form.getByRole("button", { name: "Cancel" }));
    expect(
      form.queryByRole("button", { name: "Add as new evidence" }),
    ).not.toBeInTheDocument();
  });

  it.each([
    { kind: "edit", write: editNote, result: [] },
    {
      kind: "entry",
      write: async (issue: OpenIssue) => remove(issue, "entry"),
      result: [],
    },
    {
      kind: "screenshot",
      write: async (issue: OpenIssue) => remove(issue, "screenshot"),
      result: [withoutImage],
    },
  ])(
    "refreshes stale evidence when a $kind write returns not found",
    async ({ write, result }) => {
      const issue = await openIssue();
      let items: readonly IssueEvidence[] = [issueEvidenceEntry];

      const missing = () => {
        items = result;

        return new HttpResponse(null, { status: 404 });
      };

      server.use(
        http.get(listRoute, () => evidenceList(...items)),
        http.patch(entryRoute, missing),
        http.post(`${entryRoute}/remove`, missing),
        http.post(imageRemoval, missing),
      );
      await write(issue);

      await waitFor(() => {
        expect(issue.queryClient.getQueryData(queryKey)).toStrictEqual({
          items: result,
          more: false,
        });
      });
    },
  );

  it("holds the draft and blocks a second save until a successful read reaches the conflicting revision", async () => {
    const issue = await openIssue();
    const form = await openEdit(issue);
    const notes = within(form).getByRole("textbox", { name: "Notes" });
    const save = within(form).getByRole("button", { name: "Save" });
    const read = Promise.withResolvers<void>();

    const fresh = {
      ...issueEvidenceEntry,
      title: "Another editor’s title",
      version: 3,
    };

    const patches: unknown[] = [];

    const responses = [
      HttpResponse.json(
        { detail: "The evidence version is stale.", currentVersion: 2 },
        { status: 409 },
      ),
      HttpResponse.json({ ...fresh, note: "My draft.", version: 4 }),
    ];

    onTestFinished(() => {
      read.resolve();
    });
    server.use(
      http.patch(entryRoute, async ({ request }) => {
        patches.push(await request.json());

        return responses.shift();
      }),
      http.get(listRoute, async () => {
        await read.promise;

        return new HttpResponse(null, { status: 503 });
      }),
    );
    await issue.user.clear(notes);
    await issue.user.type(notes, "My draft.");
    await issue.user.click(save);
    await expectSaveBlocked(form, "Reading the latest revision");
    read.resolve();
    await expectSaveBlocked(form, "The latest revision could not be read");
    expect(notes).toHaveValue("My draft.");
    fireEvent.submit(form);
    expect(patches).toHaveLength(1);

    let remote = issueEvidenceEntry;

    server.use(http.get(listRoute, () => evidenceList(remote)));
    await issue.user.click(
      within(form).getByRole("button", { name: "Retry reading evidence" }),
    );
    await expectSaveBlocked(form, "The latest revision could not be read");
    remote = fresh;
    await issue.user.click(
      within(form).getByRole("button", { name: "Retry reading evidence" }),
    );
    await waitFor(() => {
      expect(save).toBeEnabled();
    });
    await issue.user.click(save);
    await waitFor(() => {
      expect(patches).toStrictEqual([
        { note: "My draft.", version: 1 },
        { note: "My draft.", version: 3 },
      ]);
    });
  });

  it("allows edits when the entry's only screenshot is still uploading", async () => {
    const empty = { ...issueEvidenceEntry, note: null, media: [] };
    const upload = Promise.withResolvers<void>();
    const title = "Screenshot-only evidence, edited";
    let current = empty;

    onTestFinished(() => {
      upload.resolve();
    });
    server.use(
      http.get(listRoute, () => evidenceList(current)),
      http.post(`${entryRoute}/images`, async () => {
        await upload.promise;

        return new HttpResponse(null, { status: 503 });
      }),
      http.patch(entryRoute, () => {
        current = { ...current, title, version: 2 };

        return HttpResponse.json(current);
      }),
    );

    const issue = await openIssue();
    const first = within(await openEdit(issue));

    await issue.user.upload(
      first.getByLabelText("Add screenshots"),
      screenshot("only.png"),
    );
    await issue.user.click(first.getByRole("button", { name: "Save" }));
    await expect(
      within(issue.article).findByRole("progressbar", {
        name: "Adding only.png",
      }),
    ).resolves.toBeVisible();

    const second = within(await openEdit(issue));
    const input = second.getByRole("textbox", { name: "What does it show?" });

    await issue.user.clear(input);
    await issue.user.type(input, title);
    await issue.user.click(second.getByRole("button", { name: "Save" }));

    await expect(
      screen.findByRole("article", { name: title }),
    ).resolves.toBeVisible();
  });

  it("uses the revision read for the conflict even after a newer list refresh", async () => {
    const issue = await openIssue();
    const form = within(await openEdit(issue));
    const save = form.getByRole("button", { name: "Save" });
    const versions: unknown[] = [];

    let remote = {
      ...issueEvidenceEntry,
      title: "Second revision",
      version: 2,
    };

    server.use(
      http.get(listRoute, () => evidenceList(remote)),
      http.patch(entryRoute, async ({ request }) => {
        versions.push(await request.json());

        return HttpResponse.json(
          {
            detail: "The evidence version is stale.",
            currentVersion: remote.version,
          },
          { status: 409 },
        );
      }),
    );
    await issue.user.clear(form.getByRole("textbox", { name: "Notes" }));
    await issue.user.type(
      form.getByRole("textbox", { name: "Notes" }),
      "My draft.",
    );
    await issue.user.click(save);
    await waitFor(() => {
      expect(form.getByRole("alert")).toHaveTextContent(
        "Save again to apply them.",
      );
      expect(
        form.getByRole("textbox", { name: "What does it show?" }),
      ).toHaveValue("Second revision");
    });

    remote = { ...remote, title: "Third revision", version: 3 };
    await act(async () => issue.queryClient.invalidateQueries({ queryKey }));
    await screen.findByRole("article", { name: remote.title });
    await issue.user.click(save);

    await waitFor(() => {
      expect(
        form.getByRole("textbox", { name: "What does it show?" }),
      ).toHaveValue(remote.title);
    });
    expect(versions).toStrictEqual([
      { note: "My draft.", version: 1 },
      { note: "My draft.", version: 2 },
    ]);
  });

  it("keeps staged screenshots when a refresh uses up their places before Save", async () => {
    const { issue, form, ready, change, upload } = await openCapacityTest();

    change({ ...issueEvidenceEntry, media: ready });
    await act(async () => issue.queryClient.invalidateQueries({ queryKey }));
    await issue.user.click(form.getByRole("button", { name: "Save" }));

    await expectCapacityProblem(form);
    expect(upload).not.toHaveBeenCalled();
  });

  it("rechecks screenshot capacity when the entry save has settled", async () => {
    const { issue, form, ready, change, upload } = await openCapacityTest();
    const response = Promise.withResolvers<void>();
    const saving = Promise.withResolvers<void>();

    onTestFinished(() => {
      response.resolve();
    });
    server.use(
      http.patch(entryRoute, async () => {
        saving.resolve();
        await response.promise;

        const saved = {
          ...issueEvidenceEntry,
          media: ready,
          note: "Saved note.",
          version: 2,
        };

        change(saved);

        return HttpResponse.json(saved);
      }),
    );

    const notes = form.getByRole("textbox", { name: "Notes" });
    await issue.user.clear(notes);
    await issue.user.type(notes, "Saved note.");
    await issue.user.click(form.getByRole("button", { name: "Save" }));
    await saving.promise;

    change({ ...issueEvidenceEntry, media: ready });
    await act(async () => issue.queryClient.invalidateQueries({ queryKey }));
    response.resolve();

    await expectCapacityProblem(form);
    expect(notes).toHaveValue("Saved note.");
    expect(upload).not.toHaveBeenCalled();
  });
});
