/**
 * Helpers for pairing tests: `fetch` layers that break one route as a
 * network would, readers for tokens and stores, and a probe answer to
 * change.
 */
import { http, HttpResponse } from "msw";
import { vi } from "vitest";

import { fromBase64 } from "@/lib/pairing/encoding.ts";
import { PairingRefusedError } from "@/lib/pairing/refusals.ts";
import { problem } from "@/mocks/http.ts";
import {
  deviceByFingerprint,
  deviceTokenFingerprint,
  revokeDevice,
} from "@/mocks/pairing-state.ts";

import { server } from "./msw-server.ts";

import type { PairingHttp } from "@/lib/pairing/client.ts";
import type { PairingRefusal } from "@/lib/pairing/refusals.ts";
import type { PairingStore } from "@/lib/pairing/store.ts";

export const redeemPath = "/api/v1/pairing/redeem";

type Intercept = (
  path: string,
  send: () => Promise<Response>,
) => Promise<Response> | undefined;

/** The mock API through `fetch`; `intercept` may answer a path itself. */
export function mockHttp(intercept?: Intercept): PairingHttp {
  return {
    fetch: async (input, init) => {
      const send = async () => globalThis.fetch(input, init);
      const url = input instanceof Request ? input.url : String(input);
      const path = new URL(url, globalThis.location.origin).pathname;

      return (await intercept?.(path, send)) ?? send();
    },
    now: Date.now,
  };
}

async function failToFetch(): Promise<never> {
  throw new TypeError("Failed to fetch");
}

/** The redemption reaches the API, but its answer is lost. */
export const loseRedeemAnswer: Intercept = (path, send) => {
  if (path !== redeemPath) return;

  return (async () => {
    await send();

    return failToFetch();
  })();
};

/** The redemption never leaves the browser. */
export const dropRedeem: Intercept = (path) =>
  path === redeemPath ? failToFetch() : undefined;

/** As `loseRedeemAnswer`, and every `/me` check fails too. */
export const cutOffAfterRedeem: Intercept = (path, send) =>
  path.startsWith("/api/v1/me") ? failToFetch() : loseRedeemAnswer(path, send);

/**
 * Holds requests, once `hold` is called, until `release`: an API that is
 * slow to answer.
 */
export function heldRequests() {
  const { promise, resolve } = Promise.withResolvers<null>();
  let holding = false;

  const intercept: Intercept = (_path, send) =>
    holding
      ? (async () => {
          await promise;

          return send();
        })()
      : undefined;

  return {
    intercept,
    hold: () => {
      holding = true;
    },
    release: () => {
      resolve(null);
    },
  };
}

/** Every request fails while `online()` is false. */
export function whileOnline(online: () => boolean): Intercept {
  return () => (online() ? undefined : failToFetch());
}

/** The refusal a pairing step ends with; throws if it did not refuse. */
export async function refusalOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    if (error instanceof PairingRefusedError) return error.reason;

    throw error;
  }

  throw new Error("Expected a refusal.");
}

/** A token's claims, unchecked. */
export function claimsOf(token: string): Record<string, unknown> {
  const value: unknown = JSON.parse(
    new TextDecoder().decode(fromBase64(token.split(".")[1] ?? "")),
  );

  return typeof value === "object" && value !== null
    ? Object.fromEntries(Object.entries(value))
    : {};
}

/** The status of `GET /api/v1/me` with `token`. */
export async function meStatus(token: string) {
  const response = await globalThis.fetch("/api/v1/me", {
    headers: { Authorization: `Bearer ${token}` },
  });

  return response.status;
}

/** Removes, at the mock API, the device whose key signed `token`. */
export function revokeSigner(token: string) {
  const device = deviceByFingerprint(deviceTokenFingerprint(token) ?? "");

  if (!device) throw new Error("No device signed this token.");

  revokeDevice(device.id, device.memberId);
}

export async function pairedIn(store: PairingStore) {
  return store.readPaired();
}

export async function pendingIn(store: PairingStore) {
  return store.listPending();
}

/** The mock's probe, with token profile fields replaced. */
export function probeWith(
  profile: Readonly<Record<string, unknown>>,
  headers: HeadersInit = {},
) {
  return http.get("*/api/v1/pairing", () =>
    HttpResponse.json(
      {
        enabled: true,
        inviteVersion: "spair1",
        redeemPath,
        deviceToken: {
          type: "subspace-device+jwt",
          issuer: "subspace-device",
          audience: globalThis.location.origin,
          algorithms: ["EdDSA", "ES256"],
          maxLifetimeSeconds: 300,
          clockToleranceSeconds: 5,
          ...profile,
        },
      },
      { headers },
    ),
  );
}

const redeemRoute = "*/api/v1/pairing/redeem";

/** The redemption refused with `status` and the problem type `type`. */
export function redeemRefused(status: number, type: string) {
  return http.post(redeemRoute, () =>
    problem(status, "Refused.", { type: `urn:subspace:problem:${type}` }),
  );
}

/** Counts redemptions, answering each with a server error. */
export function countRedemptions() {
  const redeemed = vi.fn<() => void>();

  server.use(
    http.post(redeemRoute, () => {
      redeemed();

      return HttpResponse.json({}, { status: 500 });
    }),
  );

  return redeemed;
}

/** How the API, or the browser, brings about each refusal. */
export const refusalCauses: readonly (readonly [PairingRefusal, () => void])[] =
  [
    [
      "invalidRequest",
      () => {
        server.use(redeemRefused(400, "invalid-request"));
      },
    ],
    [
      "inviteUnusable",
      () => {
        server.use(redeemRefused(401, "pairing-invite-unusable"));
      },
    ],
    [
      "credentialConflict",
      () => {
        server.use(redeemRefused(409, "credential-conflict"));
      },
    ],
    [
      "unavailable",
      () => {
        server.use(
          http.get(
            "*/api/v1/pairing",
            () => new HttpResponse(null, { status: 404 }),
          ),
        );
      },
    ],
    [
      "network",
      () => {
        server.use(http.get("*/api/v1/pairing", () => HttpResponse.error()));
      },
    ],
    [
      "unconfirmed",
      () => {
        server.use(http.post(redeemRoute, () => HttpResponse.error()));
      },
    ],
    [
      "unsupportedBrowser",
      () => {
        vi.spyOn(crypto.subtle, "generateKey").mockRejectedValue(
          new DOMException("Not supported.", "NotSupportedError"),
        );
      },
    ],
  ];
