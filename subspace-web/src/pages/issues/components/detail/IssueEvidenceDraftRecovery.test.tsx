import { act, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { evidenceEntryAfterSave } from "@/integrations/issues/evidence-cache.ts";
import { pageCap } from "@/lib/api/pages.ts";
import { issueEvidenceEntry } from "@/mocks/fixtures/issues-evidence.ts";
import {
  entryRoute,
  evidenceList,
  expectFailedRefresh,
  failListReads,
  image,
  listRoute,
  openEdit,
  openIssue,
  queryKey,
  screenshot,
} from "@/test/issue-evidence-writes.ts";
import { server } from "@/test/msw-server.ts";

import type { IssueEvidence } from "@/integrations/issues/types.ts";

describe("evidence draft recovery", { timeout: 15_000 }, () => {
  it("keeps a confirmed deletion orphaned through a capped read", async () => {
    const issue = await openIssue();
    const form = within(await openEdit(issue));

    server.use(http.get(listRoute, () => evidenceList()));
    await act(async () => issue.queryClient.invalidateQueries({ queryKey }));
    await form.findByRole("button", { name: "Add as new evidence" });

    const other = {
      ...issueEvidenceEntry,
      id: "other",
      title: "Another check",
      media: [],
    };

    const cappedRead = vi.fn<({ request }: { request: Request }) => Response>(
      ({ request }) => {
        const page = Number(new URL(request.url).searchParams.get("cursor"));

        return HttpResponse.json({
          items: [
            { ...other, id: `other-${page}`, title: `${other.title} ${page}` },
          ],
          nextCursor: String(page + 1),
        });
      },
    );

    server.use(http.get(listRoute, cappedRead));
    await act(async () => issue.queryClient.invalidateQueries({ queryKey }));
    await screen.findByRole("article", { name: `${other.title} 0` });
    expect(cappedRead).toHaveBeenCalledTimes(pageCap);
    expect(issue.article).toHaveAccessibleName(
      `${issueEvidenceEntry.title} (removed)`,
    );
    expect(
      form.getByRole("button", { name: "Add as new evidence" }),
    ).toBeEnabled();
    expect(
      form.queryByRole("button", { name: "Save" }),
    ).not.toBeInTheDocument();
  });

  it("holds staged screenshots when a pending edit sees a deletion and its follow-up read fails", async () => {
    const issue = await openIssue();
    const form = within(await openEdit(issue));
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();

    const saved = {
      ...issueEvidenceEntry,
      note: "Keep my update.",
      version: 2,
    };

    const upload = vi.fn<() => Response>(() =>
      HttpResponse.json(
        { ...image, media: issueEvidenceEntry.media, mediaRevision: 1 },
        { status: 201 },
      ),
    );

    onTestFinished(() => {
      release.resolve();
    });
    server.use(
      http.patch(entryRoute, async () => {
        started.resolve();
        await release.promise;

        return HttpResponse.json(saved);
      }),
      http.post(`${entryRoute}/images`, upload),
    );
    const notes = form.getByRole("textbox", { name: "Notes" });

    await issue.user.clear(notes);
    await issue.user.type(notes, saved.note);
    await issue.user.upload(
      form.getByLabelText("Add screenshots"),
      screenshot("staged.png"),
    );
    await issue.user.click(form.getByRole("button", { name: "Save" }));
    await started.promise;

    server.use(http.get(listRoute, () => evidenceList()));
    await act(async () => issue.queryClient.invalidateQueries({ queryKey }));
    await form.findByRole("button", { name: "Add as new evidence" });
    failListReads();
    release.resolve();

    await expectFailedRefresh();
    await waitFor(() => {
      expect(
        form.getByRole("button", { name: "Add as new evidence" }),
      ).toBeEnabled();
    });
    expect(
      evidenceEntryAfterSave(
        issue.queryClient,
        issueEvidenceEntry.issueId,
        saved,
      ),
    ).toBeNull();
    expect(
      form.getByRole("button", { name: "Remove staged.png" }),
    ).toBeVisible();
    expect(upload).not.toHaveBeenCalled();
  });

  it("continues editing the recovered entry when its screenshots exceed the available places", async () => {
    const issue = await openIssue();
    const originalForm = await openEdit(issue);
    const form = within(originalForm);

    const created = {
      ...issueEvidenceEntry,
      id: "00000000-0000-4000-8000-000000000398",
      title: "Recovered evidence",
      media: [],
    };

    const ready = Array.from({ length: 11 }, (_, index) => ({
      ...image,
      id: `ready-${index}`,
      fileName: `ready-${index}.png`,
      url: image.url
        .replace(issueEvidenceEntry.id, created.id)
        .replace(image.id, `ready-${index}`),
    }));

    const added = {
      ...image,
      fileName: "first-staged.png",
      url: image.url.replace(issueEvidenceEntry.id, created.id),
    };

    let remote: IssueEvidence[] = [];

    const create = vi.fn<() => Response>(() => {
      remote = [{ ...created, media: ready }];

      return HttpResponse.json(created, { status: 201 });
    });

    const upload = vi.fn<() => Response>(() => {
      const media = [...ready, added];
      const mediaRevision = ready.length + 1;
      remote = [{ ...created, media, mediaRevision }];

      return HttpResponse.json(
        { ...added, media, mediaRevision },
        { status: 201 },
      );
    });

    const oldUpload = vi.fn<() => Response>(() =>
      HttpResponse.json(
        {
          type: "urn:subspace:problem:evidence-not-found",
          detail: "Evidence not found.",
        },
        { status: 404 },
      ),
    );

    const title = form.getByRole("textbox", { name: "What does it show?" });

    await issue.user.clear(title);
    await issue.user.type(title, created.title);
    await issue.user.upload(form.getByLabelText("Add screenshots"), [
      screenshot(added.fileName),
      screenshot("second-staged.png"),
    ]);
    server.use(
      http.get(listRoute, () => evidenceList(...remote)),
      http.post(listRoute, create),
      http.post(`${listRoute}/${created.id}/images`, upload),
      http.post(`${entryRoute}/images`, oldUpload),
    );
    await act(async () => issue.queryClient.invalidateQueries({ queryKey }));
    await issue.user.click(
      await form.findByRole("button", { name: "Add as new evidence" }),
    );

    await expect(
      form.findByText(
        "Only 1 screenshot place is left. Remove staged screenshots to continue.",
      ),
    ).resolves.toBeVisible();

    const recovered = await screen.findByRole("article", {
      name: created.title,
    });

    const uploadsBeforeSave = upload.mock.calls.length;

    const errors = vi.spyOn(console, "error");
    onTestFinished(() => {
      errors.mockRestore();
    });
    remote = [...remote, issueEvidenceEntry];
    await act(async () => issue.queryClient.invalidateQueries({ queryKey }));

    const original = await screen.findByRole("article", {
      name: issueEvidenceEntry.title,
    });

    expect([
      original.isConnected,
      recovered.contains(originalForm),
    ]).toStrictEqual([true, true]);
    expect(errors.mock.calls.map(([message]) => message)).not.toContainEqual(
      expect.stringContaining("same key"),
    );

    await issue.user.click(
      form.getByRole("button", { name: "Remove second-staged.png" }),
    );
    await issue.user.click(form.getByRole("button", { name: "Save" }));
    await expect(
      screen.findByRole("button", { name: /^first-staged\.png/u }),
    ).resolves.toBeVisible();
    expect({
      creates: create.mock.calls.length,
      uploadsBeforeSave,
      newUploads: upload.mock.calls.length,
      oldUploads: oldUpload.mock.calls.length,
    }).toStrictEqual({
      creates: 1,
      uploadsBeforeSave: 0,
      newUploads: 1,
      oldUploads: 0,
    });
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

    const patch = vi.fn<() => Response>(() =>
      HttpResponse.json(
        {
          type: "urn:subspace:problem:evidence-not-found",
          detail: "Evidence not found.",
        },
        { status: 404 },
      ),
    );

    const create = async ({ request }: { request: Request }) => {
      const { title, note, pullRequestUrl, commitSha } = created;
      await expect(request.json()).resolves.toStrictEqual({
        title,
        note,
        pullRequestUrl,
        commitSha,
        idempotencyKey: expect.any(String),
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
        const snapshot = { media: [added], mediaRevision: 1 };
        remote = [{ ...created, ...snapshot }];

        return HttpResponse.json({ ...added, ...snapshot }, { status: 201 });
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
      HttpResponse.json(
        { ...image, media: issueEvidenceEntry.media, mediaRevision: 1 },
        { status: 201 },
      ),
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

    const upload = vi.fn<() => Response>(() => {
      const staged = { ...image, fileName: "staged.png", id: "staged" };

      return HttpResponse.json(
        {
          ...staged,
          media: [...issueEvidenceEntry.media, staged],
          mediaRevision: 1,
        },
        { status: 201 },
      );
    });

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
});
