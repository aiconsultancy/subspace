/**
 * The mock API's workstation pairing: invites and devices, kept for the
 * browser tab (in `sessionStorage`) so a paired mock browser survives a
 * reload. Handlers in `handlers/pairing.ts` apply the API's rules to it.
 */
import { readStored, writeStored } from "@/lib/storage.ts";
import { toBase64Url } from "@/lib/pairing/encoding.ts";
import { isRecord } from "@/lib/is-record.ts";

/** One device of a person, as `GET /api/v1/me/devices` lists it. */
export interface MockDevice {
  readonly id: string;
  readonly memberId: string;
  readonly fingerprint: string;
  readonly algorithm: "EdDSA" | "ES256";
  readonly scopes: readonly ("api" | "irc")[];
  readonly label: string | null;
  readonly createdAt: string;
  readonly pairingInviteId: string | null;
  readonly invitedByUserId: string | null;
  readonly invitedByDeviceId: string | null;
  readonly lastUsedAt: string | null;
  readonly revokedAt: string | null;
  readonly revokedByUserId: string | null;
}

interface MockInvite {
  readonly id: string;
  readonly invite: string;
  readonly memberId: string | null;
  readonly expiresAt: number;
  readonly issuedByUserId: string | null;
  readonly issuedByDeviceId: string | null;
  readonly redeemed: boolean;
  readonly revoked: boolean;
}

interface PairingState {
  invites: MockInvite[];
  devices: MockDevice[];
  /** Members whose sample devices have been added. */
  seeded: string[];
}

const storageKey = "subspace.mock.pairing";
const inviteBytes = 48;

/**
 * An invite the mock always accepts once per tab, for trying pairing by
 * hand: `spair1.` and 64 characters, like a real one.
 */
export const sampleInvite = `spair1.${"EXAMPLE".repeat(9)}x`;

function emptyState(): PairingState {
  return { invites: [], devices: [], seeded: [] };
}

let state = emptyState();
let restored = false;

/** Storage can be blocked; the state then lasts for this page. */
function save() {
  writeStored("session", storageKey, JSON.stringify(state));
}

function textOrNull(value: unknown) {
  return typeof value === "string" ? value : null;
}

function readDevice(value: unknown): MockDevice | undefined {
  if (!isRecord(value)) return;

  const { id, memberId, fingerprint, algorithm, createdAt } = value;

  if (
    typeof id !== "string" ||
    typeof memberId !== "string" ||
    typeof fingerprint !== "string" ||
    (algorithm !== "EdDSA" && algorithm !== "ES256") ||
    typeof createdAt !== "string"
  )
    return;

  return {
    id,
    memberId,
    fingerprint,
    algorithm,
    scopes: ["api", "irc"],
    label: textOrNull(value["label"]),
    createdAt,
    pairingInviteId: textOrNull(value["pairingInviteId"]),
    invitedByUserId: textOrNull(value["invitedByUserId"]),
    invitedByDeviceId: textOrNull(value["invitedByDeviceId"]),
    lastUsedAt: textOrNull(value["lastUsedAt"]),
    revokedAt: textOrNull(value["revokedAt"]),
    revokedByUserId: textOrNull(value["revokedByUserId"]),
  };
}

function readInviteRecord(value: unknown): MockInvite | undefined {
  if (!isRecord(value)) return;

  const { id, invite, expiresAt } = value;

  if (
    typeof id !== "string" ||
    typeof invite !== "string" ||
    typeof expiresAt !== "number"
  )
    return;

  return {
    id,
    invite,
    memberId: textOrNull(value["memberId"]),
    expiresAt,
    issuedByUserId: textOrNull(value["issuedByUserId"]),
    issuedByDeviceId: textOrNull(value["issuedByDeviceId"]),
    redeemed: value["redeemed"] === true,
    revoked: value["revoked"] === true,
  };
}

function readList<T>(value: unknown, read: (item: unknown) => T | undefined) {
  return Array.isArray(value)
    ? value.flatMap((item: unknown) => {
        const parsed = read(item);

        return parsed === undefined ? [] : [parsed];
      })
    : [];
}

function restore() {
  if (restored) return;

  restored = true;

  try {
    const value: unknown = JSON.parse(
      readStored("session", storageKey) ?? "null",
    );

    if (!isRecord(value)) return;

    state = {
      invites: readList(value["invites"], readInviteRecord),
      devices: readList(value["devices"], readDevice),
      seeded: readList(value["seeded"], (item) =>
        typeof item === "string" ? item : undefined,
      ),
    };
  } catch {
    // Nothing saved.
  }
}

/** Forgets every invite and device (tests call this after each test). */
export function resetMockPairing() {
  state = emptyState();
  restored = true;
}

function randomFingerprint() {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** Sample devices for a person the first time their list is read. */
function seed(memberId: string) {
  if (state.seeded.includes(memberId)) return;

  const sample = (
    label: string,
    createdAt: string,
    revokedAt: string | null,
  ): MockDevice => ({
    id: crypto.randomUUID(),
    memberId,
    fingerprint: randomFingerprint(),
    algorithm: "EdDSA",
    scopes: ["api", "irc"],
    label,
    createdAt,
    pairingInviteId: null,
    invitedByUserId: null,
    invitedByDeviceId: null,
    lastUsedAt: revokedAt === null ? "2026-12-03T08:40:00Z" : null,
    revokedAt,
    revokedByUserId: revokedAt === null ? null : memberId,
  });

  state.seeded.push(memberId);
  state.devices.push(
    sample("Work laptop", "2026-11-20T09:00:00Z", null),
    sample("Old desktop", "2026-09-02T16:30:00Z", "2026-11-02T10:00:00Z"),
  );
}

/** A person's devices, newest first, revoked ones included. */
export function devicesOf(memberId: string) {
  restore();
  seed(memberId);
  save();

  return state.devices
    .filter((device) => device.memberId === memberId)
    .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function deviceByFingerprint(fingerprint: string) {
  restore();

  return state.devices.find((device) => device.fingerprint === fingerprint);
}

/**
 * Revokes a device and, as the API does, what it issued: its pending
 * invites, and the devices paired with its invites, in turn.
 */
export function revokeDevice(id: string, byUserId: string) {
  restore();

  const now = new Date().toISOString();
  const queue = [id];

  while (queue.length > 0) {
    const current = queue.shift();

    state.devices = state.devices.map((device) => {
      if (device.id !== current || device.revokedAt !== null) return device;

      return { ...device, revokedAt: now, revokedByUserId: byUserId };
    });
    state.invites = state.invites.map((invite) =>
      invite.issuedByDeviceId === current && !invite.redeemed
        ? { ...invite, revoked: true }
        : invite,
    );

    for (const device of state.devices)
      if (device.invitedByDeviceId === current && device.revokedAt === null)
        queue.push(device.id);
  }

  save();

  return state.devices.find((device) => device.id === id);
}

/**
 * Issues a person's own invite, revoking their earlier pending ones as the
 * API does. `byDeviceId` is the device that signed the request, if any.
 */
export function issueInvite(
  memberId: string,
  expiresInSeconds: number,
  byDeviceId: string | null,
) {
  restore();

  const invite: MockInvite = {
    id: crypto.randomUUID(),
    invite: `spair1.${toBase64Url(crypto.getRandomValues(new Uint8Array(inviteBytes)))}`,
    memberId,
    expiresAt: Date.now() + expiresInSeconds * 1000,
    issuedByUserId: memberId,
    issuedByDeviceId: byDeviceId,
    redeemed: false,
    revoked: false,
  };

  state.invites = [
    ...state.invites.map((item) =>
      item.memberId === memberId && !item.redeemed
        ? { ...item, revoked: true }
        : item,
    ),
    invite,
  ];
  save();

  return invite;
}

/** A fresh invite for the persona, for `?as=` sign-in in pairing mode. */
export function mintSampleInvite() {
  return issueInvite("", 3600, null).invite;
}

/** The usable invite with this text, if any; the sample works once. */
export function usableInvite(text: string) {
  restore();

  if (text === sampleInvite)
    return state.invites.some((item) => item.invite === sampleInvite)
      ? undefined
      : { id: crypto.randomUUID(), memberId: null, issuedByDeviceId: null };

  return state.invites.find(
    (item) =>
      item.invite === text &&
      !item.redeemed &&
      !item.revoked &&
      item.expiresAt > Date.now(),
  );
}

export interface Registration {
  readonly invite: string;
  readonly inviteId: string;
  readonly memberId: string;
  readonly fingerprint: string;
  readonly algorithm: MockDevice["algorithm"];
  readonly label: string | null;
  readonly invitedByDeviceId: string | null;
}

/** Registers a device and spends its invite, in one step. */
export function registerDevice(registration: Registration) {
  restore();

  const device: MockDevice = {
    id: crypto.randomUUID(),
    memberId: registration.memberId,
    fingerprint: registration.fingerprint,
    algorithm: registration.algorithm,
    scopes: ["api", "irc"],
    label: registration.label,
    createdAt: new Date().toISOString(),
    pairingInviteId: registration.inviteId,
    invitedByUserId: registration.memberId,
    invitedByDeviceId: registration.invitedByDeviceId,
    lastUsedAt: new Date().toISOString(),
    revokedAt: null,
    revokedByUserId: null,
  };

  const spent = state.invites.some(
    (item) => item.invite === registration.invite,
  );

  state.invites = spent
    ? state.invites.map((item) =>
        item.invite === registration.invite
          ? { ...item, redeemed: true }
          : item,
      )
    : [
        ...state.invites,
        {
          id: registration.inviteId,
          invite: registration.invite,
          memberId: registration.memberId,
          expiresAt: Date.now(),
          issuedByUserId: null,
          issuedByDeviceId: null,
          redeemed: true,
          revoked: false,
        },
      ];
  state.devices.push(device);
  save();

  return device;
}

/** The `kid` of a device token, without checking it, or undefined. */
export function deviceTokenFingerprint(token: string) {
  const [header] = token.split(".");

  if (header === undefined || header === "") return;

  try {
    const value: unknown = JSON.parse(
      atob(header.replaceAll("-", "+").replaceAll("_", "/")),
    );

    if (!isRecord(value) || value["typ"] !== "subspace-device+jwt") return;

    const kid = value["kid"];

    return typeof kid === "string" ? kid.toLowerCase() : undefined;
  } catch {
    return;
  }
}

/**
 * True for a device token the API would refuse: its device is unknown or
 * revoked. Other tokens (the mock's development tokens) pass.
 */
export function refusesDeviceToken(token: string) {
  const fingerprint = deviceTokenFingerprint(token);

  if (fingerprint === undefined) return false;

  const device = deviceByFingerprint(fingerprint);

  return device === undefined || device.revokedAt !== null;
}
