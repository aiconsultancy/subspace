import { beforeEach, describe, expect, it } from "vitest";

import { setAuthMode, setPersona } from "./state.ts";

const bearer = { Authorization: "Bearer mock-token" };

async function post(path: string, body: unknown, headers: HeadersInit = {}) {
  const response = await globalThis.fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

  return { status: response.status, body: (await response.json()) as unknown };
}

describe("the mock's pairing routes", () => {
  beforeEach(() => {
    setAuthMode("both");
    setPersona("contributor");
  });

  it.each([
    [{ expiresInSeconds: 299 }, 400],
    [{ expiresInSeconds: 86_401 }, 400],
    [{ expiresInSeconds: 900.5 }, 400],
    [{ expiresInSeconds: 900, extra: true }, 400],
    [{ expiresInSeconds: 300 }, 201],
    [{}, 201],
  ])("answers an own invite of %j with %d", async (body, status) => {
    await expect(
      post("/api/v1/me/pairing/invites", body, bearer),
    ).resolves.toMatchObject({ status });
  });

  it("needs a session for an own invite", async () => {
    await expect(post("/api/v1/me/pairing/invites", {})).resolves.toMatchObject(
      { status: 401 },
    );
  });

  it.each([
    ["an unknown field", { invite: "x", certificate: "y", extra: 1 }],
    ["no certificate", { invite: "x" }],
    [
      "a label with a line break",
      { invite: "x", certificate: "y", label: "a\nb" },
    ],
  ])("refuses a redemption with %s", async (_, body) => {
    await expect(post("/api/v1/pairing/redeem", body)).resolves.toMatchObject({
      status: 400,
      body: { type: "urn:subspace:problem:invalid-request" },
    });
  });

  it("does not pair where the configuration says no", async () => {
    setAuthMode("dev");

    await expect(
      globalThis
        .fetch("/api/v1/pairing")
        .then(async (response) => response.json()),
    ).resolves.toMatchObject({ enabled: false, deviceToken: null });
  });

  it("will not revoke someone else's device", async () => {
    const response = await globalThis.fetch(
      "/api/v1/me/devices/00000000-0000-4000-8000-00000000ffff",
      { method: "DELETE", headers: bearer },
    );

    expect(response.status).toBe(404);
  });
});
