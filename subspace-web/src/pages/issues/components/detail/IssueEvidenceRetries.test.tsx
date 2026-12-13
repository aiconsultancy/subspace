import { act, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, onTestFinished } from "vitest";

import { issueEvidenceEntry } from "@/mocks/fixtures/issues-evidence.ts";
import {
  entryRoute,
  evidenceList,
  failListReads,
  image,
  listRoute,
  openEdit,
  openIssue,
  queryKey,
  screenshot,
} from "@/test/issue-evidence-writes.ts";
import { server } from "@/test/msw-server.ts";

async function stage(
  issue: Awaited<ReturnType<typeof openIssue>>,
  name: string,
) {
  const form = within(await openEdit(issue));
  await issue.user.upload(
    form.getByLabelText("Add screenshots"),
    screenshot(name),
  );
  await issue.user.click(form.getByRole("button", { name: "Save" }));
}

async function uploadKey(request: Request) {
  return (
    /name="idempotencyKey"\r?\n\r?\n([^\r\n]+)/u.exec(
      await request.text(),
    )?.[1] ?? null
  );
}

describe("evidence retries and live reads", { timeout: 30_000 }, () => {
  it("locks an uncertain Add and retries the exact attempt", async () => {
    const attempts: unknown[] = [];
    let reads = 0;
    const readsBeforeSends: number[] = [];

    const added = {
      ...issueEvidenceEntry,
      id: crypto.randomUUID(),
      title: "Retried Add",
      media: [],
    };

    const replies = [
      HttpResponse.error(),
      HttpResponse.json(added, { status: 201 }),
    ];

    const issue = await openIssue();
    server.use(
      http.get(listRoute, () => {
        reads += 1;

        return evidenceList(issueEvidenceEntry, added);
      }),
      http.post(listRoute, async ({ request }) => {
        attempts.push(await request.json());
        readsBeforeSends.push(reads);

        return replies.shift();
      }),
    );
    await issue.user.click(
      screen.getByRole("button", { name: "Add evidence" }),
    );
    const form = within(screen.getByRole("form", { name: "Add evidence" }));
    const title = form.getByRole("textbox", { name: "What does it show?" });
    const notes = form.getByRole("textbox", { name: "Notes" });
    await issue.user.type(title, added.title);
    await issue.user.type(notes, "Example notes");
    await issue.user.click(form.getByRole("button", { name: "Add evidence" }));

    await expect(
      form.findByRole("alert", {}, { timeout: 10_000 }),
    ).resolves.toHaveTextContent("This evidence may already be saved");
    expect(title).toBeDisabled();
    expect(notes).toBeDisabled();
    expect(form.getByLabelText("Add screenshots")).toBeDisabled();
    expect(form.getByRole("button", { name: "Cancel" })).toBeEnabled();

    await issue.user.click(form.getByRole("button", { name: "Retry" }));

    await waitFor(() =>
      expect({ attempts, readsBeforeSends }).toStrictEqual({
        attempts: [
          expect.objectContaining({
            title: added.title,
            note: "Example notes",
            idempotencyKey: expect.any(String),
          }),
          attempts[0],
        ],
        readsBeforeSends: [0, 0],
      }),
    );
  });

  it("offers a fresh Add with the same fields after a removed replay", async () => {
    const attempts: { idempotencyKey: string; title: string; note: string }[] =
      [];

    const replies = [
      new HttpResponse(null, { status: 504 }),
      HttpResponse.json(
        {
          type: "urn:subspace:problem:evidence-removed",
          detail: "The evidence this request added has since been removed.",
        },
        { status: 410 },
      ),
      HttpResponse.json(
        {
          ...issueEvidenceEntry,
          id: crypto.randomUUID(),
          title: "Recovered Add",
          note: "Kept notes",
          media: [],
        },
        { status: 201 },
      ),
    ];

    server.use(
      http.post(listRoute, async ({ request }) => {
        attempts.push((await request.json()) as (typeof attempts)[number]);

        return replies.shift();
      }),
    );
    const issue = await openIssue();
    await issue.user.click(
      screen.getByRole("button", { name: "Add evidence" }),
    );
    const form = within(screen.getByRole("form", { name: "Add evidence" }));
    await issue.user.type(
      form.getByRole("textbox", { name: "What does it show?" }),
      "Recovered Add",
    );
    await issue.user.type(
      form.getByRole("textbox", { name: "Notes" }),
      "Kept notes",
    );
    await issue.user.click(form.getByRole("button", { name: "Add evidence" }));
    await issue.user.click(await form.findByRole("button", { name: "Retry" }));
    await issue.user.click(
      await form.findByRole("button", { name: "Add as new evidence" }),
    );

    await waitFor(() => expect(attempts).toHaveLength(3));
    expect(attempts[1]).toStrictEqual(attempts[0]);
    expect(attempts[2]).toStrictEqual({
      ...attempts[0],
      idempotencyKey: expect.any(String),
    });
    expect(attempts[2]?.idempotencyKey).not.toBe(attempts[0]?.idempotencyKey);
  });

  it("resends a screenshot with the same key after a lost response", async () => {
    const keys: (string | null)[] = [];
    let reads = 0;
    const readsBeforeSends: number[] = [];

    const replies = [
      HttpResponse.error(),
      HttpResponse.json(
        { ...image, media: issueEvidenceEntry.media, mediaRevision: 1 },
        { status: 201 },
      ),
    ];

    const issue = await openIssue();
    server.use(
      http.get(listRoute, () => {
        reads += 1;

        return evidenceList(issueEvidenceEntry);
      }),
      http.post(`${entryRoute}/images`, async ({ request }) => {
        keys.push(await uploadKey(request));
        readsBeforeSends.push(reads);

        return replies.shift();
      }),
    );
    await stage(issue, "lost.png");
    await issue.user.click(
      await screen.findByRole("button", { name: /^Retry lost\.png/u }),
    );
    await waitFor(() =>
      expect(keys).toStrictEqual([expect.any(String), keys[0]]),
    );
    expect(readsBeforeSends).toStrictEqual([0, 0]);
  });

  it("ignores a delayed reply when publication and removal both happened between reads", async () => {
    const issue = await openIssue();

    const uploaded = {
      ...image,
      id: crypto.randomUUID(),
      fileName: "late.png",
    };

    const response = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    onTestFinished(() => {
      response.resolve();
    });
    server.use(
      http.post(`${entryRoute}/images`, async () => {
        started.resolve();
        await response.promise;

        return HttpResponse.json(
          {
            ...uploaded,
            mediaRevision: 1,
            media: [...issueEvidenceEntry.media, uploaded],
          },
          { status: 201 },
        );
      }),
    );
    await stage(issue, uploaded.fileName);
    await started.promise;
    server.use(
      http.get(listRoute, () =>
        evidenceList({ ...issueEvidenceEntry, mediaRevision: 2 }),
      ),
    );
    await act(async () => issue.queryClient.invalidateQueries({ queryKey }));
    failListReads();
    response.resolve();
    await waitFor(() => {
      expect(
        screen.queryByRole("list", { name: "Screenshots being added" }),
      ).not.toBeInTheDocument();
    });
    expect(
      screen.queryByRole("button", { name: `Remove ${uploaded.fileName}` }),
    ).not.toBeInTheDocument();
  });

  it("counts a published screenshot just once while its reply is still in flight", async () => {
    const ready = Array.from({ length: 10 }, (_, n) => ({
      ...image,
      id: `existing-${n}`,
      fileName: `existing-${n}.png`,
      url: image.url.replace(image.id, `existing-${n}`),
    }));

    let remote = { ...issueEvidenceEntry, media: ready };
    const response = Promise.withResolvers<void>();
    const published = Promise.withResolvers<void>();
    onTestFinished(() => {
      response.resolve();
    });
    server.use(
      http.get(listRoute, () => evidenceList(remote)),
      http.post(`${entryRoute}/images`, async ({ request }) => {
        const key = await uploadKey(request);

        const uploaded = {
          ...image,
          fileName: "published.png",
          idempotencyKey: key,
        };

        remote = { ...remote, media: [...ready, uploaded], mediaRevision: 1 };
        published.resolve();
        await response.promise;

        return HttpResponse.json(
          { ...uploaded, mediaRevision: 1, media: remote.media },
          { status: 201 },
        );
      }),
    );
    const issue = await openIssue();
    await stage(issue, "published.png");
    await published.promise;
    await act(async () => issue.queryClient.invalidateQueries({ queryKey }));
    const form = within(await openEdit(issue));
    await issue.user.upload(
      form.getByLabelText("Add screenshots"),
      screenshot("fits.png"),
    );
    expect(form.getByRole("button", { name: "Remove fits.png" })).toBeVisible();
  });

  it("ends an upload once its publication is seen, so a later removal frees its place", async () => {
    const ready = Array.from({ length: 10 }, (_, n) => ({
      ...image,
      id: `existing-${n}`,
      fileName: `existing-${n}.png`,
      url: image.url.replace(image.id, `existing-${n}`),
    }));

    let remote = { ...issueEvidenceEntry, media: ready };
    const response = Promise.withResolvers<void>();
    const published = Promise.withResolvers<void>();
    onTestFinished(() => {
      response.resolve();
    });
    server.use(
      http.get(listRoute, () => evidenceList(remote)),
      http.post(`${entryRoute}/images`, async ({ request }) => {
        const key = await uploadKey(request);

        const uploaded = {
          ...image,
          fileName: "seen.png",
          idempotencyKey: key,
        };

        remote = { ...remote, media: [...ready, uploaded], mediaRevision: 1 };
        published.resolve();
        await response.promise;

        return HttpResponse.json(
          { ...uploaded, mediaRevision: 1, media: remote.media },
          { status: 201 },
        );
      }),
    );
    const issue = await openIssue();
    await stage(issue, "seen.png");
    await published.promise;
    // A read sees it published, and a later one sees it removed, while its reply is in flight.
    await act(async () => issue.queryClient.invalidateQueries({ queryKey }));
    remote = { ...remote, media: ready, mediaRevision: 2 };
    await act(async () => issue.queryClient.invalidateQueries({ queryKey }));
    await waitFor(() => {
      expect(
        screen.queryByRole("list", { name: "Screenshots being added" }),
      ).not.toBeInTheDocument();
    });
    const form = within(await openEdit(issue));
    await issue.user.upload(form.getByLabelText("Add screenshots"), [
      screenshot("one.png"),
      screenshot("two.png"),
    ]);
    expect(form.getByRole("button", { name: "Remove two.png" })).toBeVisible();
  });

  it("frees the place of an upload refused as removed and reads the evidence again", async () => {
    const ready = Array.from({ length: 11 }, (_, n) => ({
      ...image,
      id: `existing-${n}`,
      fileName: `existing-${n}.png`,
      url: image.url.replace(image.id, `existing-${n}`),
    }));

    let reads = 0;
    server.use(
      http.get(listRoute, () => {
        reads += 1;

        return evidenceList({ ...issueEvidenceEntry, media: ready });
      }),
      http.post(`${entryRoute}/images`, () =>
        HttpResponse.json(
          {
            type: "urn:subspace:problem:evidence-removed",
            title: "Gone",
            status: 410,
            detail:
              "The screenshot this request uploaded has since been removed.",
          },
          { status: 410 },
        ),
      ),
    );
    const issue = await openIssue();
    const before = reads;

    await stage(issue, "gone.png");

    const failed = await screen.findByRole("list", {
      name: "Screenshots being added",
    });

    expect(
      within(failed).queryByRole("button", { name: /^Retry gone\.png/u }),
    ).not.toBeInTheDocument();
    await waitFor(() => {
      expect(reads).toBeGreaterThan(before);
    });
    const form = within(await openEdit(issue));
    await issue.user.upload(
      form.getByLabelText("Add screenshots"),
      screenshot("fits.png"),
    );
    expect(form.getByRole("button", { name: "Remove fits.png" })).toBeVisible();
  });
});
