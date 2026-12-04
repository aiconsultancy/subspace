import { beforeEach, describe, expect, it } from "vitest";

import { call, request } from "@/test/mock-requests.ts";

import { setAuthMode, setPersona } from "./state.ts";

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
      call("/api/v1/me/pairing/invites", { method: "POST", body }),
    ).resolves.toMatchObject({ status });
  });

  it("needs a session for an own invite", async () => {
    await expect(
      call("/api/v1/me/pairing/invites", {
        method: "POST",
        body: {},
        token: null,
      }),
    ).resolves.toMatchObject({ status: 401 });
  });

  it.each([
    ["an unknown field", { invite: "x", certificate: "y", extra: 1 }],
    ["no certificate", { invite: "x" }],
    [
      "a label with a line break",
      { invite: "x", certificate: "y", label: "a\nb" },
    ],
  ])("refuses a redemption with %s", async (_, body) => {
    await expect(
      call("/api/v1/pairing/redeem", { method: "POST", body, token: null }),
    ).resolves.toMatchObject({
      status: 400,
      body: { type: "urn:subspace:problem:invalid-request" },
    });
  });

  it("does not pair where the configuration says no", async () => {
    setAuthMode("dev");

    await expect(
      call("/api/v1/pairing", { token: null }),
    ).resolves.toMatchObject({ body: { enabled: false, deviceToken: null } });
  });

  it("will not revoke someone else's device", async () => {
    const response = await request(
      "/api/v1/me/devices/00000000-0000-4000-8000-00000000ffff",
      { method: "DELETE" },
    );

    expect(response.status).toBe(404);
  });
});
