import { describe, expect, it } from "vitest";

import {
  clockOffsetSeconds,
  fetchMe,
  listOwnDevices,
  probePairing,
  redeemInvite,
  revokeOwnDevice,
} from "./client.ts";
import { PairingRefusedError } from "./refusals.ts";

import type { PairingHttp } from "./client.ts";

interface Call {
  readonly url: string;
  readonly init: RequestInit | undefined;
}

/** A fetch that answers from `respond` and records each call. */
function fakeHttp(respond: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];

  const http: PairingHttp = {
    fetch: async (input, init) => {
      const call = { url: String(input), init };

      calls.push(call);

      return respond(call);
    },
    now: () => Date.parse("2026-12-01T09:00:00Z"),
  };

  return { http, calls };
}

function callAt(calls: readonly Call[], index: number) {
  const call = calls[index];

  if (!call) throw new Error(`No call ${index}.`);

  return {
    path: new URL(call.url).pathname,
    method: call.init?.method ?? "GET",
    headers: new Headers(call.init?.headers),
    body:
      typeof call.init?.body === "string" ? JSON.parse(call.init.body) : null,
  };
}

function json(status: number, body: unknown, headers: HeadersInit = {}) {
  return Response.json(body, { status, headers });
}

const profile = {
  type: "subspace-device+jwt",
  issuer: "subspace-device",
  audience: "https://subspace.example.com",
  algorithms: ["EdDSA", "ES256"],
  maxLifetimeSeconds: 300,
  clockToleranceSeconds: 5,
};

const probe = {
  enabled: true,
  inviteVersion: "spair1",
  redeemPath: "/api/v1/pairing/redeem",
  deviceToken: profile,
};

const redemption = {
  invite: "spair1.EXAMPLE",
  certificate: "-----BEGIN CERTIFICATE-----\n…",
  label: null,
};

async function refusal(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    if (error instanceof PairingRefusedError) return error.reason;

    throw error;
  }

  throw new Error("Expected a refusal.");
}

describe("clockOffsetSeconds", () => {
  const sent = Date.parse("2026-12-01T09:00:00.000Z");

  it("reads how far the API's clock is ahead or behind", () => {
    expect(
      clockOffsetSeconds("Tue, 01 Dec 2026 09:02:00 GMT", sent, sent + 200),
    ).toBe(120);
    expect(
      clockOffsetSeconds("Tue, 01 Dec 2026 08:59:00 GMT", sent, sent + 200),
    ).toBe(-60);
  });

  it("ignores the header's own resolution and a missing header", () => {
    expect(
      clockOffsetSeconds("Tue, 01 Dec 2026 09:00:01 GMT", sent, sent + 400),
    ).toBe(0);
    expect(clockOffsetSeconds(null, sent, sent)).toBe(0);
    expect(clockOffsetSeconds("not a date", sent, sent)).toBe(0);
  });
});

describe("probePairing", () => {
  it("reads the probe and the clock offset, without a token", async () => {
    const { http, calls } = fakeHttp(() =>
      json(200, probe, { Date: "Tue, 01 Dec 2026 09:04:59 GMT" }),
    );

    await expect(probePairing(http)).resolves.toStrictEqual({
      capabilities: probe,
      clockOffsetSeconds: 300,
    });
    expect(callAt(calls, 0).path).toBe("/api/v1/pairing");
    expect(callAt(calls, 0).headers.has("Authorization")).toBe(false);
  });

  it.each([
    ["a 404 from an older API", () => json(404, {}), "unavailable"],
    [
      "pairing turned off",
      () => json(200, { ...probe, enabled: false, deviceToken: null }),
      "unavailable",
    ],
    [
      "a probe it cannot follow",
      () => json(200, { ...probe, inviteVersion: "spair9" }),
      "unavailable",
    ],
    ["a server error", () => json(503, {}), "network"],
    [
      "no answer",
      () => {
        throw new TypeError("Failed to fetch");
      },
      "network",
    ],
  ])("refuses on %s", async (_, respond, reason) => {
    const { http } = fakeHttp(respond);

    await expect(refusal(probePairing(http))).resolves.toBe(reason);
  });
});

describe("redeemInvite", () => {
  const paired = {
    memberId: "00000000-0000-4000-8000-000000000001",
    organisationId: "00000000-0000-4000-8000-000000000002",
    credentialId: "00000000-0000-4000-8000-000000000003",
    fingerprint: "ab".repeat(32),
    scopes: ["api", "irc"],
    deviceToken: profile,
  };

  it("posts the invite and certificate, with no token and no empty label", async () => {
    const { http, calls } = fakeHttp(() => json(201, paired));

    await expect(
      redeemInvite(http, "/api/v1/pairing/redeem", redemption),
    ).resolves.toStrictEqual({
      kind: "paired",
      paired: {
        memberId: paired.memberId,
        organisationId: paired.organisationId,
        credentialId: paired.credentialId,
        fingerprint: paired.fingerprint,
      },
    });

    const call = callAt(calls, 0);

    expect(call.method).toBe("POST");
    expect(call.headers.has("Authorization")).toBe(false);
    expect(call.headers.get("Content-Type")).toBe("application/json");
    expect(call.body).toStrictEqual({
      invite: redemption.invite,
      certificate: redemption.certificate,
    });
  });

  it("sends a label when there is one", async () => {
    const { http, calls } = fakeHttp(() => json(201, paired));

    await redeemInvite(http, "/api/v1/pairing/redeem", {
      ...redemption,
      label: "Desk laptop",
    });

    expect(callAt(calls, 0).body).toMatchObject({
      label: "Desk laptop",
    });
  });

  it.each([
    [400, "urn:subspace:problem:invalid-request", "invalidRequest"],
    [401, "urn:subspace:problem:pairing-invite-unusable", "inviteUnusable"],
    [409, "urn:subspace:problem:credential-conflict", "credentialConflict"],
    [404, "urn:subspace:problem:pairing-unavailable", "unavailable"],
    [401, "about:blank", "inviteUnusable"],
    [409, "urn:subspace:problem:pairing-invite-unusable", "inviteUnusable"],
  ])("reads a %d %s as %s", async (status, type, reason) => {
    const { http } = fakeHttp(() => json(status, { type, status }));

    await expect(
      redeemInvite(http, "/api/v1/pairing/redeem", redemption),
    ).resolves.toStrictEqual({ kind: "refused", reason });
  });

  it.each([
    ["no answer", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["a server error", () => json(500, { type: "about:blank" })],
    ["a gateway timeout", () => json(504, {})],
    ["a 201 it cannot read", () => json(201, { memberId: 1 })],
  ])("leaves the outcome unknown on %s", async (_, respond) => {
    const { http } = fakeHttp(respond);

    await expect(
      redeemInvite(http, "/api/v1/pairing/redeem", redemption),
    ).resolves.toStrictEqual({ kind: "unknown" });
  });
});

describe("signed calls", () => {
  it("reads who a token signs in as", async () => {
    const { http, calls } = fakeHttp(() =>
      json(200, {
        userId: "u1",
        displayName: "Sample Person",
        username: null,
        isAdmin: false,
      }),
    );

    await expect(fetchMe(http, "token")).resolves.toStrictEqual({
      kind: "ok",
      member: {
        userId: "u1",
        displayName: "Sample Person",
        username: null,
        isAdmin: false,
      },
    });
    expect(callAt(calls, 0).headers.get("Authorization")).toBe("Bearer token");
  });

  it("tells a refused token from no answer", async () => {
    await expect(
      fetchMe(fakeHttp(() => json(401, {})).http, "token"),
    ).resolves.toStrictEqual({ kind: "unauthorised" });
    await expect(
      fetchMe(fakeHttp(() => json(502, {})).http, "token"),
    ).resolves.toStrictEqual({ kind: "unknown" });
  });

  it("lists the person's devices and revokes one", async () => {
    const { http, calls } = fakeHttp(devicesOrRevoke);

    await expect(listOwnDevices(http, "token")).resolves.toStrictEqual([
      { id: "d1", current: true, invitedByDeviceId: null, revokedAt: null },
      {
        id: "d2",
        current: false,
        invitedByDeviceId: "d1",
        revokedAt: "2026-11-01",
      },
    ]);
    await expect(revokeOwnDevice(http, "token", "d/1")).resolves.toBe(true);
    expect(callAt(calls, 1)).toMatchObject({
      method: "DELETE",
      path: "/api/v1/me/devices/d%2F1",
    });
  });
});

/** Lists two devices, or accepts a revocation. */
function devicesOrRevoke({ init }: Call) {
  return init?.method === "DELETE"
    ? json(200, {})
    : json(200, {
        items: [
          {
            id: "d1",
            current: true,
            invitedByDeviceId: null,
            revokedAt: null,
          },
          { id: "d2", invitedByDeviceId: "d1", revokedAt: "2026-11-01" },
          { nothing: true },
        ],
      });
}
