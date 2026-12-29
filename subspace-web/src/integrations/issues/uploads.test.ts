import { HttpResponse, http } from "msw";
import { describe, expect, it, onTestFinished } from "vitest";

import { watchProjectEvidence } from "@/test/project-evidence.ts";
import { issueEvidenceEntry } from "@/mocks/fixtures/issues-evidence.ts";
import { server } from "@/test/msw-server.ts";
import { createTestServices, signInAs } from "@/test/services.ts";

import { issueEvidenceQuery } from "./evidence-cache.ts";
import { issueKeys } from "./keys.ts";
import { issueUploadsFor } from "./uploads.ts";

import type { IssueEvidence } from "./types.ts";

const attachment = { key: "PLAT-4", kind: "attachment" } as const;

const evidence = {
  key: "PLAT-31",
  kind: "evidence",
  evidenceId: issueEvidenceEntry.id,
} as const;

const listRoute = "*/api/v1/issues/PLAT-31/evidence";
const imageRoute = `${listRoute}/${evidence.evidenceId}/images`;
const [image] = issueEvidenceEntry.media;

if (image === undefined) throw new Error("Missing screenshot fixture.");

const uploadReply = {
  ...image,
  media: [image],
  mediaRevision: issueEvidenceEntry.mediaRevision + 1,
};

const screenshot = {
  file: new File(["sample"], "screenshot.png", { type: "image/png" }),
  type: "image/png",
};

async function uploadKey(request: Request) {
  return (
    /name="idempotencyKey"\r?\n\r?\n([^\r\n]+)/u.exec(
      await request.text(),
    )?.[1] ?? null
  );
}

/** An issue file the rules take; jsdom never sends its bytes. */
const notes = {
  file: new File(["# Notes\n"], "notes.md", { type: "text/markdown" }),
  type: "text/markdown",
};

/** Sends a file to PLAT-4 that the API fails, and waits for the failure. */
async function failedUpload() {
  server.use(
    http.post("*/api/v1/issues/PLAT-4/attachments", () =>
      HttpResponse.json({}, { status: 503 }),
    ),
  );

  const services = createTestServices();

  await signInAs(services, "admin");

  const uploads = issueUploadsFor(services);

  uploads.send(attachment, [notes]);
  await expect
    .poll(() => uploads.entries(attachment).map((entry) => entry.state))
    .toStrictEqual(["failed"]);

  return { services, uploads };
}

function wouldWarnOnUnload() {
  const event = new Event("beforeunload", { cancelable: true });

  globalThis.dispatchEvent(event);

  return event.defaultPrevented;
}

function uploadId(entries: readonly { id: number }[], index: number) {
  const entry = entries[index];

  if (!entry) throw new Error("Missing upload");

  return entry.id;
}

describe("issue uploads", () => {
  it("shares two slots, cancels waiting and active files and advances without waiting for a reply", async () => {
    const services = createTestServices();

    await signInAs(services, "admin");
    const uploads = issueUploadsFor(services);
    const project = { kind: "project", key: "PLAT" } as const;
    const response = Promise.withResolvers<void>();
    let started = 0;

    onTestFinished(() => {
      response.resolve();
      services.sessionResets.run();
    });

    async function hold() {
      started += 1;
      await response.promise;

      return HttpResponse.json({}, { status: 201 });
    }

    server.use(
      http.post("*/api/v1/issues/PLAT-4/attachments", async () => hold()),
      http.post("*/api/v1/projects/PLAT/attachments", async () => hold()),
    );
    uploads.send(attachment, [notes, notes]);
    uploads.send(project, [notes, notes]);
    await expect.poll(() => started).toBe(2);
    expect(uploads.entries(project).map((entry) => entry.state)).toStrictEqual([
      "queued",
      "queued",
    ]);

    const next = uploadId(uploads.entries(project), 1);

    uploads.dismiss(project, uploadId(uploads.entries(project), 0));
    uploads.dismiss(attachment, uploadId(uploads.entries(attachment), 0));
    await expect.poll(() => started).toBe(3);
    expect(uploads.entries(project)).toMatchObject([
      { id: next, state: "sending" },
    ]);

    for (const entry of uploads.entries(attachment))
      uploads.dismiss(attachment, entry.id);

    expect(wouldWarnOnUnload()).toBe(true);
    uploads.dismiss(project, next);
    expect(wouldWarnOnUnload()).toBe(false);
  });

  it("releases a slot on failure and queues a retry behind waiting files", async () => {
    const services = createTestServices();

    await signInAs(services, "admin");
    const uploads = issueUploadsFor(services);
    const response = Promise.withResolvers<void>();
    let started = 0;

    onTestFinished(() => {
      response.resolve();
      services.sessionResets.run();
    });
    server.use(
      http.post(
        "*/api/v1/issues/PLAT-4/attachments",
        () => {
          started += 1;

          return HttpResponse.error();
        },
        { once: true },
      ),
      http.post("*/api/v1/issues/PLAT-4/attachments", async () => {
        started += 1;
        await response.promise;

        return HttpResponse.json({}, { status: 201 });
      }),
    );
    uploads.send(attachment, [notes, notes, notes, notes]);

    const states = () =>
      uploads.entries(attachment).map((entry) => entry.state);

    await expect
      .poll(states)
      .toStrictEqual(["failed", "sending", "sending", "queued"]);
    await expect.poll(() => started).toBe(3);
    uploads.retry(attachment, uploadId(uploads.entries(attachment), 0));
    uploads.dismiss(attachment, uploadId(uploads.entries(attachment), 1));
    await expect.poll(states).toStrictEqual(["queued", "sending", "sending"]);
    response.resolve();
    await expect.poll(states).toStrictEqual([]);
    expect(started).toBe(5);
  });

  it("drops queued files when the session ends", async () => {
    const services = createTestServices();
    await signInAs(services, "admin");
    const uploads = issueUploadsFor(services);
    server.use(
      http.post("*/api/v1/issues/PLAT-4/attachments", () =>
        HttpResponse.error(),
      ),
    );
    uploads.send(attachment, [notes, notes, notes]);
    expect(uploads.entries(attachment)).toHaveLength(3);
    services.sessionResets.run();
    expect(uploads.entries(attachment)).toHaveLength(0);
    expect(wouldWarnOnUnload()).toBe(false);
  });

  it("warns until the last issue transfer ends, including a retry", async () => {
    const { services, uploads } = await failedUpload();

    expect(wouldWarnOnUnload()).toBe(false);

    const response = Promise.withResolvers<void>();

    onTestFinished(() => {
      response.resolve();
    });
    server.use(
      http.post("*/api/v1/issues/PLAT-4/attachments", async () => {
        await response.promise;

        return HttpResponse.json({}, { status: 201 });
      }),
      http.post(imageRoute, () => HttpResponse.error()),
    );

    for (const { id } of uploads.entries(attachment))
      uploads.retry(attachment, id);
    expect(wouldWarnOnUnload()).toBe(true);
    uploads.send(evidence, [screenshot]);
    await expect
      .poll(() => uploads.entries(evidence))
      .toMatchObject([{ state: "failed" }]);

    services.accessResets.run();
    expect(wouldWarnOnUnload()).toBe(true);

    response.resolve();
    await expect.poll(() => uploads.entries(attachment)).toHaveLength(0);
    expect(wouldWarnOnUnload()).toBe(false);
  });

  it("stops warning on failure and when the session ends", async () => {
    const { services, uploads } = await failedUpload();

    uploads.send(attachment, [notes]);
    expect(wouldWarnOnUnload()).toBe(true);
    await expect
      .poll(() => uploads.entries(attachment))
      .toMatchObject([{ state: "failed" }, { state: "failed" }]);
    expect(wouldWarnOnUnload()).toBe(false);

    uploads.send(attachment, [notes]);
    expect(wouldWarnOnUnload()).toBe(true);
    services.sessionResets.run();
    expect(wouldWarnOnUnload()).toBe(false);
  });

  it("keeps a failed file, with Retry, across an access change", async () => {
    const { services, uploads } = await failedUpload();

    services.accessResets.run();

    expect(uploads.entries(attachment)).toMatchObject([
      { name: "notes.md", state: "failed", canRetry: true },
    ]);
  });

  it("forgets the files when the session ends", async () => {
    const { services, uploads } = await failedUpload();

    await services.auth.signOut();

    expect(uploads.entries(attachment)).toHaveLength(0);
  });

  it("clears one evidence entry's uploads and keeps the issue's other uploads", async () => {
    const { uploads } = await failedUpload();

    const evidence = {
      key: "PLAT-4",
      kind: "evidence",
      evidenceId: "first",
    } as const;

    const otherEvidence = { ...evidence, evidenceId: "second" };

    server.use(
      http.post("*/api/v1/issues/PLAT-4/evidence/:evidenceId/images", () =>
        HttpResponse.json({}, { status: 503 }),
      ),
    );

    uploads.send(evidence, [screenshot]);
    uploads.send(otherEvidence, [screenshot]);
    await expect
      .poll(() =>
        [evidence, otherEvidence].map((target) =>
          uploads.entries(target).map((entry) => entry.state),
        ),
      )
      .toStrictEqual([["failed"], ["failed"]]);

    uploads.clearTarget(evidence);

    expect(uploads.entries(evidence)).toHaveLength(0);
    expect(uploads.entries(otherEvidence)).toMatchObject([
      { name: "screenshot.png", state: "failed", canRetry: true },
    ]);
    expect(uploads.entries(attachment)).toMatchObject([
      { name: "notes.md", state: "failed", canRetry: true },
    ]);
  });

  it("lets a screenshot refused at the entry's limit be retried", async () => {
    const services = createTestServices();
    const uploads = issueUploadsFor(services);

    await signInAs(services);

    server.use(
      http.post(imageRoute, () =>
        HttpResponse.json(
          { detail: "An evidence entry can have at most 12 screenshots." },
          { status: 409 },
        ),
      ),
    );
    uploads.send(evidence, [screenshot]);

    await expect
      .poll(() => uploads.entries(evidence))
      .toMatchObject([
        { state: "failed", canRetry: true, error: { kind: "refused" } },
      ]);

    server.use(
      http.post(imageRoute, () =>
        HttpResponse.json(uploadReply, { status: 201 }),
      ),
    );

    for (const { id } of uploads.entries(evidence)) uploads.retry(evidence, id);

    await expect.poll(() => uploads.entries(evidence)).toHaveLength(0);
  });

  it("sends a single request on 413 and gives each queued job its own key", async () => {
    const services = createTestServices();
    const uploads = issueUploadsFor(services);
    const keys: (FormDataEntryValue | null)[] = [];

    await signInAs(services);
    server.use(
      http.post(imageRoute, async ({ request }) => {
        const key = await uploadKey(request);

        keys.push(key);

        return new HttpResponse(null, { status: 413 });
      }),
    );
    uploads.send(evidence, [screenshot, screenshot]);

    await expect
      .poll(() => uploads.entries(evidence))
      .toMatchObject([
        { state: "failed", error: { status: 413 } },
        { state: "failed", error: { status: 413 } },
      ]);
    expect(keys).toStrictEqual([expect.any(String), expect.any(String)]);
    expect(new Set(keys).size).toBe(2);
  });

  it("retries with the same key and refreshes Activity and the destination project after an issue move", async () => {
    const services = createTestServices();
    const { queryClient } = services;
    const uploads = issueUploadsFor(services);
    const target = { ...evidence, key: issueEvidenceEntry.issueId };
    const newActivity = issueKeys.activity(target.key);

    const keys: (FormDataEntryValue | null)[] = [];

    const replies = [
      HttpResponse.error(),
      HttpResponse.json(uploadReply, { status: 201 }),
    ];

    await signInAs(services);
    server.use(
      http.post(
        `*/api/v1/issues/${target.key}/evidence/${target.evidenceId}/images`,
        async ({ request }) => {
          keys.push(await uploadKey(request));

          return replies.shift();
        },
      ),
    );

    uploads.send(target, [screenshot]);
    await expect
      .poll(() => uploads.entries(target))
      .toMatchObject([{ state: "failed", canRetry: true }]);
    await queryClient.query({ queryKey: newActivity, queryFn: async () => [] });

    const sourceInvalidated = watchProjectEvidence(queryClient, "PLAT");
    const destinationInvalidated = watchProjectEvidence(queryClient, "NEW");

    // The issue moved while the upload waited: its old detail is still cached, read earlier.
    for (const [identifier, projectKey, updatedAt] of [
      ["PLAT-31", "PLAT", Date.now() - 1],
      ["NEW-1", "NEW", Date.now() + 1],
    ] as const) {
      queryClient.setQueryData(
        issueKeys.detail(identifier),
        { id: target.key, identifier, projectKey },
        { updatedAt },
      );
    }

    for (const { id } of uploads.entries(target)) uploads.retry(target, id);

    await expect.poll(() => uploads.entries(target)).toHaveLength(0);
    expect(keys).toStrictEqual([expect.any(String), keys[0]]);
    expect(queryClient.getQueryState(newActivity)?.isInvalidated).toBe(true);
    expect(sourceInvalidated()).toBe(false);
    expect(destinationInvalidated()).toBe(true);
  });

  it("ends a failed upload, without retrying it, once a read lists its screenshot", async () => {
    const services = createTestServices();
    const { queryClient } = services;
    const uploads = issueUploadsFor(services);
    let sent = 0;
    let key = "";

    await signInAs(services);
    server.use(
      http.post(imageRoute, async ({ request }) => {
        sent += 1;
        key = String(await uploadKey(request));

        return HttpResponse.error();
      }),
    );
    uploads.send(evidence, [screenshot]);
    await expect
      .poll(() => uploads.entries(evidence))
      .toMatchObject([{ state: "failed", canRetry: true }]);

    const failed = uploads.entries(evidence).map(({ id }) => id);

    // The lost request was published after all: a read lists it under its key.
    queryClient.setQueryData(issueKeys.issueEvidence(evidence.key), {
      items: [
        {
          ...issueEvidenceEntry,
          media: [{ ...image, idempotencyKey: key }],
        },
      ],
      more: false,
    });

    expect(uploads.entries(evidence)).toStrictEqual([]);
    expect(failed).toHaveLength(1);

    for (const id of failed) uploads.retry(evidence, id);
    expect(sent).toBe(1);
  });

  it("keeps a removed screenshot out of the list when its upload response arrives late", async () => {
    const services = createTestServices();
    const { queryClient } = services;
    const uploads = issueUploadsFor(services);
    const response = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const without = { ...issueEvidenceEntry, media: [] };
    let remote: IssueEvidence = without;

    const read = async () =>
      queryClient.query({
        ...issueEvidenceQuery(services, evidence.key),
        staleTime: 0,
      });

    onTestFinished(() => {
      response.resolve();
    });
    server.use(
      http.get(listRoute, () =>
        HttpResponse.json({ items: [remote], nextCursor: null }),
      ),
      http.post(imageRoute, async () => {
        started.resolve();
        await response.promise;

        return HttpResponse.json(
          { ...image, mediaRevision: 1, media: [image] },
          { status: 201 },
        );
      }),
    );
    await signInAs(services);
    await read();
    uploads.send(evidence, [screenshot]);
    await started.promise;

    remote = { ...without, mediaRevision: 1, media: [image] };
    await expect(read()).resolves.toStrictEqual({
      items: [remote],
      more: false,
    });
    remote = { ...without, mediaRevision: 2 };
    await expect(read()).resolves.toStrictEqual({
      items: [remote],
      more: false,
    });
    response.resolve();

    await expect.poll(() => uploads.entries(evidence)).toHaveLength(0);
    expect(
      queryClient.getQueryData(issueKeys.issueEvidence(evidence.key)),
    ).toStrictEqual({ items: [remote], more: false });
  });
});
