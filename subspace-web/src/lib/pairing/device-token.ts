/**
 * Device tokens: the JWT a paired browser signs for every API request. The
 * API's "Device tokens" contract: header `alg`, `typ` and `kid` (the
 * fingerprint); claims `iss`, `sub` (the fingerprint), `aud`, `iat`, `exp`
 * at most the profile's maximum after `iat`, and a fresh `jti`, which the
 * API accepts once. So a token is never reused: sign one per request.
 */
import { isRecord } from "@/lib/is-record.ts";

import { toBase64Url } from "./encoding.ts";
import { isKeyAlgorithm, signBytes } from "./keys.ts";

import type { KeyAlgorithm } from "./keys.ts";
import type { components } from "@/lib/api/generated/schema.d.ts";

/** What the API's `GET /api/v1/pairing` says devices sign. */
export type DeviceTokenProfile = components["schemas"]["DeviceTokenProfile"];

/** The capability probe, `GET /api/v1/pairing`. */
export type PairingCapabilities = components["schemas"]["PairingCapabilities"];

const deviceTokenType = "subspace-device+jwt";
const deviceTokenIssuer = "subspace-device";
const inviteVersion = "spair1";

/** The longest lifetime this app asks for: the update stream's three minutes. */
const preferredLifetimeSeconds = 180;

/** Headroom below the profile's maximum, for clocks that disagree. */
const lifetimeMarginSeconds = 60;
const shortestLifetimeSeconds = 30;

function readStrings(value: unknown) {
  return Array.isArray(value) &&
    value.every((item): item is string => typeof item === "string")
    ? value
    : undefined;
}

/**
 * Reads a probe answer. Undefined when it is not one this app can follow:
 * another invite version or token kind, or no algorithm it knows.
 */
export function readPairingCapabilities(
  body: unknown,
): PairingCapabilities | undefined {
  if (!isRecord(body)) return;

  const { enabled, inviteVersion: version, redeemPath, deviceToken } = body;

  if (typeof enabled !== "boolean" || version !== inviteVersion) return;

  if (redeemPath !== "/api/v1/pairing/redeem") return;

  if (!enabled || deviceToken === null)
    return { enabled: false, inviteVersion, redeemPath, deviceToken: null };

  const profile = readDeviceTokenProfile(deviceToken);

  return profile
    ? { enabled, inviteVersion, redeemPath, deviceToken: profile }
    : undefined;
}

/** Reads a device token profile, from the probe or from storage. */
export function readDeviceTokenProfile(
  value: unknown,
): DeviceTokenProfile | undefined {
  if (!isRecord(value)) return;

  const {
    type,
    issuer,
    audience,
    algorithms,
    maxLifetimeSeconds,
    clockToleranceSeconds,
  } = value;

  const known = readStrings(algorithms)?.filter(
    (algorithm): algorithm is KeyAlgorithm => isKeyAlgorithm(algorithm),
  );

  if (
    type !== deviceTokenType ||
    issuer !== deviceTokenIssuer ||
    typeof audience !== "string" ||
    audience === "" ||
    known === undefined ||
    known.length === 0 ||
    typeof maxLifetimeSeconds !== "number" ||
    !Number.isInteger(maxLifetimeSeconds) ||
    maxLifetimeSeconds < shortestLifetimeSeconds ||
    typeof clockToleranceSeconds !== "number" ||
    !Number.isInteger(clockToleranceSeconds)
  )
    return;

  return {
    type,
    issuer,
    audience,
    algorithms: known,
    maxLifetimeSeconds,
    clockToleranceSeconds,
  };
}

/**
 * How long a token lives: three minutes, or less when the API's maximum
 * leaves no minute of headroom. Each request signs its own, so a short
 * lifetime costs nothing; the update stream reconnects when its token ends.
 */
export function tokenLifetimeSeconds(profile: DeviceTokenProfile) {
  return Math.max(
    shortestLifetimeSeconds,
    Math.min(
      preferredLifetimeSeconds,
      profile.maxLifetimeSeconds - lifetimeMarginSeconds,
    ),
  );
}

export interface DeviceTokenInput {
  readonly privateKey: CryptoKey;
  readonly algorithm: KeyAlgorithm;
  readonly fingerprint: string;
  readonly profile: DeviceTokenProfile;
  /** Whole seconds since the epoch, by the API's clock. */
  readonly issuedAt: number;
  readonly lifetimeSeconds: number;
  /** Defaults to a random UUID. */
  readonly jti?: string;
}

function encodeJson(value: unknown) {
  return toBase64Url(new TextEncoder().encode(JSON.stringify(value)));
}

/** Signs one device token in compact JWS form. */
export async function signDeviceToken(input: DeviceTokenInput) {
  const header = {
    alg: input.algorithm,
    typ: input.profile.type,
    kid: input.fingerprint,
  };

  const claims = {
    iss: input.profile.issuer,
    sub: input.fingerprint,
    aud: input.profile.audience,
    iat: input.issuedAt,
    exp: input.issuedAt + input.lifetimeSeconds,
    jti: input.jti ?? crypto.randomUUID(),
  };

  const signingInput = `${encodeJson(header)}.${encodeJson(claims)}`;

  const signature = await signBytes(
    input.privateKey,
    input.algorithm,
    new TextEncoder().encode(signingInput),
  );

  return `${signingInput}.${toBase64Url(signature)}`;
}
