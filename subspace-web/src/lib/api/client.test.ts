import { http, HttpResponse } from "msw";
import { describe, expect, it, vi } from "vitest";

import { server } from "@/test/msw-server.ts";

import { AuthenticationRequiredError } from "@/lib/auth/adapter.ts";
import { createApiClient, isApiRequest } from "./client.ts";
import { ApiError } from "./errors.ts";

describe("isApiRequest", () => {
  it("accepts only this origin's /api/ paths", () => {
    expect(isApiRequest(`${globalThis.location.origin}/api/v1/me`)).toBe(true);
    expect(isApiRequest(`${globalThis.location.origin}/config.json`)).toBe(
      false,
    );
    expect(isApiRequest("https://example.com/api/v1/me")).toBe(false);
  });
});

describe("createApiClient", () => {
  it("sends the token and returns the data", async () => {
    const seen = vi.fn<(authorization: string | null) => void>();

    server.use(
      http.get("*/api/v1/me/initiatives", ({ request }) => {
        seen(request.headers.get("Authorization"));

        return HttpResponse.json({ items: [] });
      }),
    );

    const api = createApiClient({ getAccessToken: async () => "token-1" });

    await expect(
      api.unwrap(api.client.GET("/api/v1/me/initiatives")),
    ).resolves.toStrictEqual({
      items: [],
    });
    expect(seen).toHaveBeenCalledWith("Bearer token-1");
  });

  it("throws a typed error with the correlation ID and reports it", async () => {
    server.use(
      http.get("*/api/v1/me/initiatives", () =>
        HttpResponse.json(
          {
            type: "about:blank",
            title: "Conflict",
            status: 409,
            detail: "Moved on.",
            currentVersion: 3,
          },
          {
            status: 409,
            headers: {
              "Content-Type": "application/problem+json",
              "X-Correlation-Id": "c-1",
            },
          },
        ),
      ),
    );

    const onError = vi.fn<(error: ApiError) => void>();
    const api = createApiClient({ getAccessToken: async () => "t", onError });
    const failure = api.unwrap(api.client.GET("/api/v1/me/initiatives"));

    await expect(failure).rejects.toMatchObject({
      kind: "versionConflict",
      currentVersion: 3,
      correlationId: "c-1",
    });
    expect(onError).toHaveBeenCalledWith(expect.any(ApiError));
  });

  it("turns a network failure into a network error", async () => {
    server.use(http.get("*/api/v1/me/initiatives", () => HttpResponse.error()));

    const api = createApiClient({ getAccessToken: async () => "t" });

    await expect(
      api.unwrap(api.client.GET("/api/v1/me/initiatives")),
    ).rejects.toMatchObject({
      kind: "network",
    });
  });

  it("does not call the API when sign-in is needed", async () => {
    const api = createApiClient({
      getAccessToken: async () => {
        throw new AuthenticationRequiredError();
      },
    });

    await expect(
      api.unwrap(api.client.GET("/api/v1/me/initiatives")),
    ).rejects.toMatchObject({
      kind: "unauthorised",
    });
  });
});

/** A request's media type, without its parameters. */
function mediaType(request: Request) {
  return (request.headers.get("Content-Type") ?? "").split(";")[0];
}

describe("the API client's form upload", () => {
  it("sends the form with the token and returns the answer", async () => {
    const seen =
      vi.fn<(authorization: string | null, type: string | undefined) => void>();

    // Jsdom cannot hand a File's bytes to the test server, so only the
    // request's shape is checked here; the browser tests send real files.
    server.use(
      http.post("*/api/v1/issues/PLAT-1/attachments", ({ request }) => {
        seen(request.headers.get("Authorization"), mediaType(request));

        return HttpResponse.json({ mediaId: "m-1" }, { status: 201 });
      }),
    );

    const api = createApiClient({ getAccessToken: async () => "token-2" });
    const form = new FormData();

    form.append(
      "file",
      new File(["hello"], "notes.txt", { type: "text/plain" }),
    );

    await expect(
      api.upload("/api/v1/issues/PLAT-1/attachments", form),
    ).resolves.toStrictEqual({ mediaId: "m-1" });
    expect(seen).toHaveBeenCalledWith("Bearer token-2", "multipart/form-data");
  });

  it("throws and reports the API's refusal", async () => {
    server.use(
      http.post("*/api/v1/issues/PLAT-1/attachments", () =>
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

    await expect(
      api.upload("/api/v1/issues/PLAT-1/attachments", new FormData()),
    ).rejects.toMatchObject({
      kind: "invalid",
      correlationId: "c-2",
      problem: { detail: "This file type or size is not supported." },
    });
    expect(onError).toHaveBeenCalledWith(expect.any(ApiError));
  });

  it("turns no answer into a network error, and needs a sign-in first", async () => {
    server.use(
      http.post("*/api/v1/issues/PLAT-1/attachments", () =>
        HttpResponse.error(),
      ),
    );

    const api = createApiClient({ getAccessToken: async () => "t" });

    const signedOut = createApiClient({
      getAccessToken: async () => {
        throw new AuthenticationRequiredError();
      },
    });

    await expect(
      api.upload("/api/v1/issues/PLAT-1/attachments", new FormData()),
    ).rejects.toMatchObject({ kind: "network" });
    await expect(
      signedOut.upload("/api/v1/issues/PLAT-1/attachments", new FormData()),
    ).rejects.toMatchObject({ kind: "unauthorised" });
  });
});
