import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { server } from "@/test/msw-server.ts";
import { createTestServices, signInAs } from "@/test/services.ts";

import { issueUploadsFor } from "./uploads.ts";

const attachment = { key: "PLAT-4", kind: "attachment" } as const;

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

  uploads.send(attachment, [notes], uploads.generation);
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

  it("refuses a file passed to the queue with a previous session generation", async () => {
    const { services, uploads } = await failedUpload();
    const generation = uploads.generation;

    await services.auth.signOut();
    await signInAs(services, "contributor");
    uploads.send(attachment, [notes], generation);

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

    const screenshot = {
      file: new File(["sample"], "screenshot.png", { type: "image/png" }),
      type: "image/png",
    };

    server.use(
      http.post("*/api/v1/issues/PLAT-4/evidence/:evidenceId/images", () =>
        HttpResponse.json({}, { status: 503 }),
      ),
    );

    uploads.send(evidence, [screenshot], uploads.generation);
    uploads.send(otherEvidence, [screenshot], uploads.generation);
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
});
