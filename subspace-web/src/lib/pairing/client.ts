/**
 * The pairing routes, called with `fetch` directly: the probe and the
 * redemption take no token, and the calls signed with a device token run
 * before the app's session (and so its API client) is signed in. Requests
 * go to this origin only; nothing here logs a token or an invite.
 */
import { isRecord } from "@/lib/is-record.ts";

import { readPairingCapabilities } from "./device-token.ts";
import { PairingRefusedError, redemptionProblemTypes } from "./refusals.ts";

import type { PairingCapabilities } from "./device-token.ts";
import type { PairingRefusal } from "./refusals.ts";
import type { components } from "@/lib/api/generated/schema.d.ts";

export interface PairingHttp {
  readonly fetch: typeof globalThis.fetch;
  /** Milliseconds since the epoch, by this browser's clock. */
  readonly now: () => number;
}

/** The probe's answer and how far this browser's clock is from the API's. */
export interface Probe {
  readonly capabilities: PairingCapabilities;
  /** Seconds to add to this browser's clock to read the API's. */
  readonly clockOffsetSeconds: number;
}

/** The parts of a redemption's answer this code keeps. */
export type DevicePaired = Pick<
  components["schemas"]["DevicePaired"],
  "credentialId" | "fingerprint" | "memberId" | "organisationId"
>;

const probePath = "/api/v1/pairing";
const mePath = "/api/v1/me";
const devicesPath = "/api/v1/me/devices";

/** Below this, a difference is the `Date` header's one-second resolution. */
const ignoredSkewSeconds = 2;
const halfSecond = 500;

function url(path: string) {
  return new URL(path, globalThis.location.origin);
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

/**
 * The API's clock less this browser's, in whole seconds, from a response's
 * `Date` header and the request's round trip; 0 when it is unknown or
 * within the header's resolution. Device tokens are dated by the API's
 * clock, so a browser whose clock is wrong can still sign in.
 */
export function clockOffsetSeconds(
  date: string | null,
  sentAt: number,
  receivedAt: number,
) {
  const server = date === null ? Number.NaN : Date.parse(date);

  if (Number.isNaN(server)) return 0;

  const seconds = (server + halfSecond - (sentAt + receivedAt) / 2) / 1000;

  return Math.abs(seconds) < ignoredSkewSeconds ? 0 : Math.round(seconds);
}

/**
 * `GET /api/v1/pairing`. Refuses with `unavailable` when this API does not
 * pair (404, `enabled: false`, or an answer this app cannot follow), and
 * with `network` when it cannot be reached.
 */
export async function probePairing(http: PairingHttp): Promise<Probe> {
  const sentAt = http.now();
  let response: Response;

  try {
    response = await http.fetch(url(probePath), {
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
  } catch {
    throw new PairingRefusedError("network");
  }

  if (response.status === 404) throw new PairingRefusedError("unavailable");

  if (!response.ok) throw new PairingRefusedError("network");

  const capabilities = readPairingCapabilities(await readJson(response));

  if (!capabilities?.enabled) throw new PairingRefusedError("unavailable");

  return {
    capabilities,
    clockOffsetSeconds: clockOffsetSeconds(
      response.headers.get("Date"),
      sentAt,
      http.now(),
    ),
  };
}

export interface Redemption {
  readonly invite: string;
  readonly certificate: string;
  readonly label: string | null;
}

export type RedeemOutcome =
  | { readonly kind: "paired"; readonly paired: DevicePaired }
  | { readonly kind: "refused"; readonly reason: PairingRefusal }
  /** No answer, or one that settles nothing: the key may be registered. */
  | { readonly kind: "unknown" };

const refusedStatuses: Readonly<Record<number, PairingRefusal>> = {
  400: "invalidRequest",
  401: "inviteUnusable",
  404: "unavailable",
  409: "credentialConflict",
};

function readPaired(body: unknown): DevicePaired | undefined {
  if (!isRecord(body)) return;

  const { memberId, organisationId, credentialId, fingerprint } = body;

  if (
    typeof memberId !== "string" ||
    typeof organisationId !== "string" ||
    typeof credentialId !== "string" ||
    typeof fingerprint !== "string"
  )
    return;

  return { memberId, organisationId, credentialId, fingerprint };
}

/** The redemption's JSON body; no label property when there is none. */
function redemptionBody({ invite, certificate, label }: Redemption) {
  const body: Record<string, string> = { invite, certificate };

  if (label !== null) body["label"] = label;

  return body;
}

/** Request options with a bearer token, and the abort signal if any. */
function signedInit(token: string, signal: AbortSignal | undefined) {
  const init: RequestInit = { headers: authorised(token), cache: "no-store" };

  if (signal) init.signal = signal;

  return init;
}

/**
 * `POST /api/v1/pairing/redeem`, with no bearer token: the invite in the
 * body is the authority. A refusal's problem `type` decides its reason;
 * anything that is not a clear answer is `unknown`.
 */
export async function redeemInvite(
  http: PairingHttp,
  redeemPath: string,
  redemption: Redemption,
): Promise<RedeemOutcome> {
  let response: Response;

  try {
    response = await http.fetch(url(redeemPath), {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      cache: "no-store",
      body: JSON.stringify(redemptionBody(redemption)),
    });
  } catch {
    return { kind: "unknown" };
  }

  if (response.status === 201) {
    const paired = readPaired(await readJson(response));

    return paired ? { kind: "paired", paired } : { kind: "unknown" };
  }

  const byStatus = refusedStatuses[response.status];

  if (byStatus === undefined) return { kind: "unknown" };

  const body = await readJson(response);
  const type = isRecord(body) ? body["type"] : undefined;

  const byType =
    typeof type === "string" ? redemptionProblemTypes[type] : undefined;

  return { kind: "refused", reason: byType ?? byStatus };
}

/** Who a device token signs in as, from `GET /api/v1/me`. */
export interface SignedInMember {
  readonly userId: string;
  readonly displayName: string | null;
  readonly username: string | null;
  readonly isAdmin: boolean;
}

export type MeOutcome =
  | { readonly kind: "ok"; readonly member: SignedInMember }
  /** 401: the token proves nothing (unknown, revoked, or not yet committed). */
  | { readonly kind: "unauthorised" }
  /** No answer, or an answer that is neither. */
  | { readonly kind: "unknown" };

function authorised(token: string) {
  return { Accept: "application/json", Authorization: `Bearer ${token}` };
}

/** A freshly signed `GET /api/v1/me`: signing in, as the API defines it. */
export async function fetchMe(
  http: PairingHttp,
  token: string,
): Promise<MeOutcome> {
  let response: Response;

  try {
    response = await http.fetch(url(mePath), {
      headers: authorised(token),
      cache: "no-store",
    });
  } catch {
    return { kind: "unknown" };
  }

  if (response.status === 401) return { kind: "unauthorised" };

  if (!response.ok) return { kind: "unknown" };

  const body = await readJson(response);

  if (!isRecord(body) || typeof body["userId"] !== "string")
    return { kind: "unknown" };

  const { userId, displayName, username, isAdmin } = body;

  return {
    kind: "ok",
    member: {
      userId,
      displayName: typeof displayName === "string" ? displayName : null,
      username: typeof username === "string" ? username : null,
      isAdmin: isAdmin === true,
    },
  };
}

/** The fields of `GET /api/v1/me/devices` this code reads. */
export interface DeviceSummary {
  readonly id: string;
  readonly current: boolean;
  readonly invitedByDeviceId: string | null;
  readonly revokedAt: string | null;
}

/** `GET /api/v1/me/devices`; undefined when it cannot be read. */
export async function listOwnDevices(
  http: PairingHttp,
  token: string,
  signal?: AbortSignal,
): Promise<DeviceSummary[] | undefined> {
  try {
    const response = await http.fetch(
      url(devicesPath),
      signedInit(token, signal),
    );

    if (!response.ok) return;

    const body = await readJson(response);
    const items = isRecord(body) ? body["items"] : undefined;

    if (!Array.isArray(items)) return;

    return items.flatMap((item: unknown) => {
      if (!isRecord(item) || typeof item["id"] !== "string") return [];

      const { invitedByDeviceId, revokedAt } = item;

      return [
        {
          id: item["id"],
          current: item["current"] === true,
          invitedByDeviceId:
            typeof invitedByDeviceId === "string" ? invitedByDeviceId : null,
          revokedAt: typeof revokedAt === "string" ? revokedAt : null,
        },
      ];
    });
  } catch {
    return;
  }
}

/** `DELETE /api/v1/me/devices/{id}`; true when the API revoked it. */
export async function revokeOwnDevice(
  http: PairingHttp,
  token: string,
  id: string,
  signal?: AbortSignal,
) {
  try {
    const response = await http.fetch(
      url(`${devicesPath}/${encodeURIComponent(id)}`),
      { ...signedInit(token, signal), method: "DELETE" },
    );

    return response.ok;
  } catch {
    return false;
  }
}
