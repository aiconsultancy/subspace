import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { server } from "@/test/msw-server.ts";
import { createTestServices, signInAs } from "@/test/services.ts";

import { issueUploadsFor } from "./uploads.ts";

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

  uploads.send("PLAT-4", [notes]);
  await expect
    .poll(() => uploads.entries("PLAT-4").map((entry) => entry.state))
    .toStrictEqual(["failed"]);

  return { services, uploads };
}

describe("issue uploads", () => {
  it("keeps a failed file, with Retry, across an access change", async () => {
    const { services, uploads } = await failedUpload();

    services.accessResets.run();

    expect(uploads.entries("PLAT-4")).toMatchObject([
      { name: "notes.md", state: "failed", canRetry: true },
    ]);
  });

  it("forgets the files when the session ends", async () => {
    const { services, uploads } = await failedUpload();

    await services.auth.signOut();

    expect(uploads.entries("PLAT-4")).toHaveLength(0);
  });
});
