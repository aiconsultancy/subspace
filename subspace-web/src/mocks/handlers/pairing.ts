/**
 * Workstation pairing: the probe, redemption, a person's own invites and
 * devices. Redemption reads the certificate and computes its fingerprint as
 * the API does, so a paired mock browser's device tokens name a device the
 * mock knows; `mockRoute` refuses a token of a revoked or unknown device.
 */
import { HttpResponse, http } from "msw";

import {
  certificateDer,
  certificateFingerprint,
} from "@/lib/pairing/certificate.ts";
import { readInvite } from "@/lib/pairing/invite.ts";
import { isRecord } from "@/lib/is-record.ts";
import { organisationId } from "@/mocks/fixtures/people.ts";
import { mockRoute, problem } from "@/mocks/http.ts";
import {
  deviceByFingerprint,
  deviceTokenFingerprint,
  devicesOf,
  issueInvite,
  registerDevice,
  revokeDevice,
  usableInvite,
} from "@/mocks/pairing-state.ts";
import { signedInPerson } from "@/mocks/scope.ts";
import { mockState } from "@/mocks/state.ts";

import type { MockDevice } from "@/mocks/pairing-state.ts";

const problemTypes = {
  invalidRequest: "urn:subspace:problem:invalid-request",
  inviteUnusable: "urn:subspace:problem:pairing-invite-unusable",
  credentialConflict: "urn:subspace:problem:credential-conflict",
  unavailable: "urn:subspace:problem:pairing-unavailable",
} as const;

const noStore = { "Cache-Control": "no-store" };
const maxInviteLength = 256;
const maxLabelLength = 120;
const minimumInviteSeconds = 300;
const maximumInviteSeconds = 86_400;
const defaultInviteSeconds = 3600;

/** The DER of the Ed25519 object identifier, 1.3.101.112. */
const ed25519Oid = [0x06, 0x03, 0x2b, 0x65, 0x70] as const;

function containsBytes(haystack: Uint8Array, needle: readonly number[]) {
  return haystack.some((_, start) =>
    needle.every((byte, offset) => haystack[start + offset] === byte),
  );
}

function pairingOn() {
  return mockState().auth !== "dev";
}

function unavailable() {
  return problem(404, "This API does not pair devices.", {
    type: problemTypes.unavailable,
  });
}

function invalid(detail: string) {
  return problem(400, detail, { type: problemTypes.invalidRequest });
}

/** The device that signed the request, when a device token did. */
function signingDevice(request: Request) {
  const token = (request.headers.get("Authorization") ?? "").replace(
    /^Bearer /u,
    "",
  );

  const fingerprint = deviceTokenFingerprint(token);

  return fingerprint === undefined
    ? undefined
    : deviceByFingerprint(fingerprint);
}

function wire(device: MockDevice, current: MockDevice | undefined) {
  return { ...device, current: device.id === current?.id, headscale: null };
}

async function readBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

function isLabel(value: unknown) {
  return (
    value === undefined ||
    value === null ||
    (typeof value === "string" &&
      value.length > 0 &&
      value.length <= maxLabelLength &&
      value.trim() === value &&
      !/[\n\r\t]/u.test(value))
  );
}

/** `POST /api/v1/pairing/redeem`, with the API's checks in its order. */
async function redeem(request: Request) {
  if (!pairingOn()) return unavailable();

  if (!(request.headers.get("Content-Type") ?? "").includes("application/json"))
    return invalid("Send an application/json body.");

  const body = await readBody(request);

  if (!isRecord(body)) return invalid("The request contains invalid fields.");

  const { invite, certificate, label } = body;
  const known = new Set(["invite", "certificate", "label"]);

  if (
    Object.keys(body).some((key) => !known.has(key)) ||
    typeof invite !== "string" ||
    invite.length > maxInviteLength ||
    typeof certificate !== "string" ||
    !isLabel(label)
  )
    return invalid("The request contains invalid fields.");

  const der = certificateDer(certificate);

  if (!der)
    return invalid(
      "Send one PEM certificate (-----BEGIN CERTIFICATE-----) in DER encoding.",
    );

  const pending =
    readInvite(invite) === invite ? usableInvite(invite) : undefined;

  if (!pending)
    return problem(401, "The pairing invite cannot be used.", {
      type: problemTypes.inviteUnusable,
    });

  const fingerprint = await certificateFingerprint(der);

  if (deviceByFingerprint(fingerprint))
    return problem(409, "This certificate is already registered.", {
      type: problemTypes.credentialConflict,
    });

  const person = signedInPerson();
  const algorithm = containsBytes(der, ed25519Oid) ? "EdDSA" : "ES256";

  const device = registerDevice({
    invite,
    inviteId: pending.id,
    memberId: person.id,
    fingerprint,
    algorithm,
    label: typeof label === "string" ? label : null,
    invitedByDeviceId: pending.issuedByDeviceId,
  });

  return HttpResponse.json(
    {
      memberId: person.id,
      organisationId,
      credentialId: device.id,
      fingerprint,
      scopes: ["api", "irc"],
      deviceToken: profile(new URL(request.url).origin),
    },
    { status: 201, headers: noStore },
  );
}

function profile(origin: string) {
  return {
    type: "subspace-device+jwt",
    issuer: "subspace-device",
    audience: origin,
    algorithms: ["EdDSA", "ES256"],
    maxLifetimeSeconds: 300,
    clockToleranceSeconds: 5,
  };
}

function readLifetime(body: unknown) {
  if (!isRecord(body)) return;

  if (Object.keys(body).some((key) => key !== "expiresInSeconds")) return;

  const seconds = body["expiresInSeconds"] ?? defaultInviteSeconds;

  return typeof seconds === "number" &&
    Number.isInteger(seconds) &&
    seconds >= minimumInviteSeconds &&
    seconds <= maximumInviteSeconds
    ? seconds
    : undefined;
}

export const handlers = [
  http.get(
    "*/api/v1/pairing",
    mockRoute(
      ({ request }) =>
        HttpResponse.json({
          enabled: pairingOn(),
          inviteVersion: "spair1",
          redeemPath: "/api/v1/pairing/redeem",
          deviceToken: pairingOn()
            ? profile(new URL(request.url).origin)
            : null,
        }),
      { anonymous: true },
    ),
  ),

  http.post(
    "*/api/v1/pairing/redeem",
    mockRoute(async ({ request }) => redeem(request), { anonymous: true }),
  ),

  http.post(
    "*/api/v1/me/pairing/invites",
    mockRoute(async ({ request }) => {
      if (!pairingOn()) return unavailable();

      const seconds = readLifetime(await readBody(request));

      if (seconds === undefined)
        return problem(400, "The request contains invalid fields.");

      const person = signedInPerson();

      const issued = issueInvite(
        person.id,
        seconds,
        signingDevice(request)?.id ?? null,
      );

      return HttpResponse.json(
        {
          inviteId: issued.id,
          memberId: person.id,
          memberCreated: false,
          invite: issued.invite,
          expiresAt: new Date(issued.expiresAt).toISOString(),
        },
        { status: 201, headers: { "Cache-Control": "private, no-store" } },
      );
    }),
  ),

  http.get(
    "*/api/v1/me/devices",
    mockRoute(({ request }) => {
      const current = signingDevice(request);

      return HttpResponse.json({
        items: devicesOf(signedInPerson().id).map((device) =>
          wire(device, current),
        ),
      });
    }),
  ),

  http.delete<{ credentialId: string }>(
    "*/api/v1/me/devices/:credentialId",
    mockRoute(({ request, params }) => {
      const person = signedInPerson();

      const owned = devicesOf(person.id).some(
        (device) => device.id === params.credentialId,
      );

      if (!owned) return problem(404, "No such device.");

      const device = revokeDevice(params.credentialId, person.id);

      return device
        ? HttpResponse.json(wire(device, signingDevice(request)))
        : problem(404, "No such device.");
    }),
  ),
];
