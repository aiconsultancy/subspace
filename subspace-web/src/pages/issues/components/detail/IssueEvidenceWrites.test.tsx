import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { projectEvidenceKeys } from "@/integrations/project-evidence/keys.ts";
import { defaultEvidenceFilters } from "@/pages/project-evidence/filters.ts";
import { issueEvidenceEntry } from "@/mocks/fixtures/issues-evidence.ts";
import {
  entryRoute,
  evidenceList,
  expectFailedRefresh,
  failListReads,
  image,
  imageName,
  listRoute,
  neighbour,
  openEdit,
  openIssue,
  queryKey,
  screenshot,
  withoutImage,
} from "@/test/issue-evidence-writes.ts";
import { server } from "@/test/msw-server.ts";

import type { IssueEvidence } from "@/integrations/issues/types.ts";

async function expectSaveBlocked(form: HTMLElement, message: string) {
  await waitFor(() => {
    expect(within(form).getByRole("alert")).toHaveTextContent(message);
    expect(within(form).getByRole("button", { name: "Save" })).toBeDisabled();
  });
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
  it("keeps a successful upload visible when the list refresh fails", async () => {
    const issue = await openIssue();
    const form = await openEdit(issue);

    const projectEvidence = projectEvidenceKeys.list(
      "PLAT",
      defaultEvidenceFilters,
    );

    const otherEvidence = projectEvidenceKeys.list(
      "MOB",
      defaultEvidenceFilters,
    );

    issue.queryClient.setQueryData(projectEvidence, {
      pages: [],
      pageParams: [],
    });
    issue.queryClient.setQueryData(otherEvidence, {
      pages: [],
      pageParams: [],
    });

    const added = {
      ...image,
      id: "00000000-0000-4000-8000-000000000398",
      url: image.url.replace(image.id, "00000000-0000-4000-8000-000000000398"),
      fileName: "uploaded.png",
    };

    server.use(
      http.post(`${entryRoute}/images`, () =>
        HttpResponse.json(
          {
            ...added,
            mediaRevision: 1,
            media: [...issueEvidenceEntry.media, added],
          },
          { status: 201 },
        ),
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
    expect(
      issue.queryClient.getQueryState(projectEvidence)?.isInvalidated,
    ).toBe(true);
    expect(issue.queryClient.getQueryState(otherEvidence)?.isInvalidated).toBe(
      false,
    );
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

              return evidenceList({
                ...issueEvidenceEntry,
                mediaRevision: 1,
                media: [first],
              });
            }),
          );

          return HttpResponse.json(
            { ...first, mediaRevision: 1, media: [first] },
            { status: 201 },
          );
        },
        { once: true },
      ),
      http.post(`${entryRoute}/images`, async () => {
        await secondResponse.promise;

        return HttpResponse.json(
          { ...second, mediaRevision: 2, media: [first, second] },
          { status: 201 },
        );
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
