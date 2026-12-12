import { HttpResponse, http } from "msw";
import { describe, expect, it, onTestFinished } from "vitest";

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

const screenshot = {
  file: new File(["sample"], "screenshot.png", { type: "image/png" }),
  type: "image/png",
};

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

describe("issue uploads", () => {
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
      http.post(imageRoute, () => HttpResponse.json(image, { status: 201 })),
    );

    for (const { id } of uploads.entries(evidence)) uploads.retry(evidence, id);

    await expect.poll(() => uploads.entries(evidence)).toHaveLength(0);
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

        return HttpResponse.json(image, { status: 201 });
      }),
    );
    await signInAs(services);
    await read();
    uploads.send(evidence, [screenshot]);
    await started.promise;

    remote = { ...without, media: [image] };
    await expect(read()).resolves.toStrictEqual({
      items: [remote],
      more: false,
    });
    remote = without;
    await expect(read()).resolves.toStrictEqual({
      items: [without],
      more: false,
    });
    response.resolve();

    await expect.poll(() => uploads.entries(evidence)).toHaveLength(0);
    expect(
      queryClient.getQueryData(issueKeys.issueEvidence(evidence.key)),
    ).toStrictEqual({ items: [without], more: false });
  });
});
