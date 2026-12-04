import { describe, expect, it } from "vitest";

import { people } from "./fixtures/people.ts";
import { applyMockParams, failNext, mockState, setPersona } from "./state.ts";

async function get(path: string, token: string | null = "mock-admin") {
  const headers = new Headers();

  if (token !== null) headers.set("Authorization", `Bearer ${token}`);

  return fetch(new URL(path, globalThis.location.origin), { headers });
}

describe("the mock API", () => {
  it("refuses a request without a token as the API does", async () => {
    const response = await get("/api/v1/me", null);

    expect(response.status).toBe(401);
    expect(response.headers.get("Content-Type")).toContain(
      "application/problem+json",
    );
  });

  it("answers as the persona", async () => {
    setPersona("contributor");

    const response = await get("/api/v1/me");

    await expect(response.json()).resolves.toMatchObject({
      userId: people.rui.id,
      isAdmin: false,
    });
  });

  it("keeps projects to the persona's initiatives", async () => {
    setPersona("viewer");

    const response = await get("/api/v1/projects?includeArchived=true");
    const body = (await response.json()) as { items: { key: string }[] };

    expect(body.items.map((project) => project.key).toSorted()).toStrictEqual([
      "LEG",
      "PLAT",
    ]);
  });

  it.each(["0", "201", "two"])("refuses the limit %s", async (limit) => {
    const response = await get(`/api/v1/projects?limit=${limit}`);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      detail: "Use a limit from 1 to 200 (default 50).",
    });
  });

  it("pages with an opaque cursor", async () => {
    const first = await get("/api/v1/projects?includeArchived=true&limit=2");

    const page = (await first.json()) as {
      items: unknown[];
      nextCursor: string;
    };

    expect(page.items).toHaveLength(2);

    const second = await get(
      `/api/v1/projects?includeArchived=true&limit=2&cursor=${page.nextCursor}`,
    );

    await expect(second.json()).resolves.toMatchObject({ nextCursor: null });
  });

  it.each([409, 422, 403, 500] as const)(
    "fails the next matching request with %i, once",
    async (status) => {
      failNext({ status, path: "/api/v1/me", method: "GET" });

      const failed = await get("/api/v1/me");

      expect(failed.status).toBe(status);
      expect(failed.headers.get("X-Correlation-Id")).not.toBeNull();
      expect((await get("/api/v1/me")).status).toBe(200);
    },
  );

  it("fails a request at the network level", async () => {
    failNext({ status: 0, path: "/api/v1/me", method: "GET" });

    await expect(get("/api/v1/me")).rejects.toThrow(TypeError);
  });

  it("reads the persona, API mode, latency and failure from the address", () => {
    const signInAs = applyMockParams(
      new URLSearchParams("as=viewer&api=today&latency=0&fail=500:/api/v1/me"),
    );

    expect(signInAs).toBe("viewer");
    expect(mockState()).toMatchObject({
      persona: "viewer",
      api: "today",
      latencyMs: 0,
    });
  });

  it("queues one failure for each fail parameter", async () => {
    applyMockParams(
      new URLSearchParams("fail=503:/api/v1/me&fail=503:/api/v1/me"),
    );

    expect((await get("/api/v1/me")).status).toBe(503);
    expect((await get("/api/v1/me")).status).toBe(503);
    expect((await get("/api/v1/me")).status).toBe(200);
  });
});
