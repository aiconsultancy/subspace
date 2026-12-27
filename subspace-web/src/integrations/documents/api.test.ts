import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { server } from "@/test/msw-server.ts";
import { createTestServices, signInAs } from "@/test/services.ts";

import { fetchDocument } from "./api.ts";

describe("fetchDocument", () => {
  it("does not take a project's document for an issue document", async () => {
    server.use(
      http.get("*/api/v1/documents/:reference", ({ params }) =>
        HttpResponse.json({
          id: params["reference"],
          title: "Release plan",
          version: 1,
          revisionNumber: 1,
        }),
      ),
    );

    const services = createTestServices();

    await signInAs(services);

    await expect(
      fetchDocument(services.api, "0b0f7a52-0000-4000-8000-000000000001"),
    ).rejects.toMatchObject({ kind: "notFound", status: 404 });
  });
});
