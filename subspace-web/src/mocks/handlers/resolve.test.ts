import { describe, expect, it } from "vitest";

import { call, send } from "@/test/mock-requests.ts";

import type { components } from "@/lib/api/generated/schema.d.ts";

describe("mock reference cards", () => {
  it("answers each reference in order, whatever the case of its repository", async () => {
    const references = ["Marsh/Tracker#43", "marsh/tracker#999", "upload-1"];

    const { body } = await call<components["schemas"]["ReferenceCards"]>(
      "/resolve",
      { method: "POST", body: { references } },
    );

    expect(body.items).toMatchObject([
      {
        reference: "Marsh/Tracker#43",
        status: "available",
        pullRequest: { number: 43, state: "open", review: "approved" },
      },
      { reference: "marsh/tracker#999", status: "missing", pullRequest: null },
      { reference: "upload-1", kind: "chatUpload", status: "missing" },
    ]);
  });

  it("takes 1 to 50 references", async () => {
    const statuses = await Promise.all(
      [0, 50, 51].map(async (length) => {
        const references = Array.from({ length }, (_, index) => `a/b#${index}`);
        const response = await send("POST", "/resolve", { references });

        return response.status;
      }),
    );

    expect(statuses).toStrictEqual([400, 200, 400]);
  });
});
