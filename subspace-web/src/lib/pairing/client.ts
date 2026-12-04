/**
 * The two pairing routes that take no token, called with `fetch` directly:
 * the probe and the redemption. Calls signed with a device token go through
 * the typed API client (see `device-pairing.ts`). Requests go to this
 * origin only; nothing here logs a token or an invite.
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
