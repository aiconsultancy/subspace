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
