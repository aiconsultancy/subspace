import { http, HttpResponse } from "msw";
import { describe, expect, it, vi } from "vitest";

import { server } from "@/test/msw-server.ts";

import { AuthenticationRequiredError } from "@/lib/auth/adapter.ts";
import { createApiClient } from "./client.ts";
import { ApiError } from "./errors.ts";
import { progressFetch } from "./progress-fetch.ts";

import type { ApiClient } from "./client.ts";

const route = "*/api/v1/issues/PLAT-1/attachments";

/** Posts a small form through the typed client with `progressFetch`. */
async function post(api: ApiClient) {
  const form = new FormData();

  form.append("file", new File(["hello"], "notes.txt", { type: "text/plain" }));

  return api.unwrap(
    api.client.POST("/api/v1/issues/{reference}/attachments", {
      params: { path: { reference: "PLAT-1" } },
      body: { file: "notes.txt" },
      bodySerializer: () => form,
      fetch: progressFetch(),
    }),
  );
}

/** A request's media type, without its parameters. */
function mediaType(request: Request) {
  return (request.headers.get("Content-Type") ?? "").split(";")[0];
}

describe("a request sent with progressFetch", () => {
  it("goes with the client's token and returns the typed answer", async () => {
    const seen =
      vi.fn<(authorization: string | null, type: string | undefined) => void>();

    server.use(
      http.post(route, ({ request }) => {
        seen(request.headers.get("Authorization"), mediaType(request));

        return HttpResponse.json({ mediaId: "m-1" }, { status: 201 });
      }),
    );

    const api = createApiClient({ getAccessToken: async () => "token-2" });

    await expect(post(api)).resolves.toStrictEqual({ mediaId: "m-1" });
    expect(seen).toHaveBeenCalledWith("Bearer token-2", "multipart/form-data");
  });

  it("throws and reports the API's refusal as the client does", async () => {
    server.use(
      http.post(route, () =>
        HttpResponse.json(
          {
            type: "about:blank",
            title: "Bad request",
            status: 400,
            detail: "This file type or size is not supported.",
          },
          {
            status: 400,
            headers: {
              "Content-Type": "application/problem+json",
              "X-Correlation-Id": "c-2",
            },
          },
        ),
      ),
    );

    const onError = vi.fn<(error: ApiError) => void>();
    const api = createApiClient({ getAccessToken: async () => "t", onError });

    await expect(post(api)).rejects.toMatchObject({
      kind: "invalid",
      correlationId: "c-2",
      problem: { detail: "This file type or size is not supported." },
    });
    expect(onError).toHaveBeenCalledWith(expect.any(ApiError));
  });

  it("turns no answer into a network error, and needs a sign-in first", async () => {
    server.use(http.post(route, () => HttpResponse.error()));

    const api = createApiClient({ getAccessToken: async () => "t" });

    const signedOut = createApiClient({
      getAccessToken: async () => {
        throw new AuthenticationRequiredError();
      },
    });

    await expect(post(api)).rejects.toMatchObject({ kind: "network" });
    await expect(post(signedOut)).rejects.toMatchObject({
      kind: "unauthorised",
    });
  });
});
