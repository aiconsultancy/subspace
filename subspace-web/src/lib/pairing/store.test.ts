import { describe, expect, it } from "vitest";

import { pairedIn, pendingIn } from "@/test/pairing.ts";

import { PairingRefusedError } from "./refusals.ts";
import {
  indexedDbPairingStore,
  memoryPairingStore,
  readPairedDevice,
  readPendingDevice,
} from "./store.ts";

import type { DeviceCredential, PairedDevice, PendingDevice } from "./store.ts";

async function keyPair() {
  return crypto.subtle.generateKey({ name: "Ed25519" }, false, [
    "sign",
    "verify",
  ]);
}

const profile = {
  type: "subspace-device+jwt",
  issuer: "subspace-device",
  audience: "https://subspace.example.com",
  algorithms: ["EdDSA"],
  maxLifetimeSeconds: 300,
  clockToleranceSeconds: 5,
} as const;

async function credential(fingerprint: string): Promise<DeviceCredential> {
  return {
    version: 1,
    keyPair: await keyPair(),
    algorithm: "EdDSA",
    certificate: "-----BEGIN CERTIFICATE-----\n…",
    fingerprint,
    label: "Desk laptop",
    profile: { ...profile, algorithms: [...profile.algorithms] },
  };
}

async function pendingDevice(fingerprint: string): Promise<PendingDevice> {
  return {
    ...(await credential(fingerprint)),
    kind: "pending",
    inviteHash: "cd".repeat(32),
    createdAt: "2026-12-01T09:00:00Z",
  };
}

async function pairedDevice(fingerprint: string): Promise<PairedDevice> {
  return {
    ...(await credential(fingerprint)),
    kind: "paired",
    credentialId: "00000000-0000-4000-8000-000000000003",
    memberId: "00000000-0000-4000-8000-000000000001",
    organisationId: null,
    account: { name: "Sample Person", username: null },
    pairedAt: "2026-12-01T09:00:00Z",
  };
}

describe("stored records", () => {
  it("reads back what was written", async () => {
    const paired = await pairedDevice("ab".repeat(32));
    const pending = await pendingDevice("ef".repeat(32));

    expect(readPairedDevice(paired)).toStrictEqual(paired);
    expect(readPendingDevice(pending)).toStrictEqual(pending);
  });

  it.each([
    ["another version", { version: 2 }],
    ["a key that is not a CryptoKey", { keyPair: { privateKey: "d" } }],
    ["an unknown algorithm", { algorithm: "RS256" }],
    ["a fingerprint that is not hex", { fingerprint: "AB".repeat(32) }],
    ["no profile", { profile: null }],
    ["no member", { memberId: 7 }],
  ])("ignores a paired record with %s", async (_, change) => {
    expect(
      readPairedDevice({ ...(await pairedDevice("ab".repeat(32))), ...change }),
    ).toBeUndefined();
  });

  it("does not read a pending key as a paired one", async () => {
    expect(
      readPairedDevice(await pendingDevice("ab".repeat(32))),
    ).toBeUndefined();
  });
});

describe("memoryPairingStore", () => {
  it("drops only the confirmed pending key once a device is paired", async () => {
    const store = memoryPairingStore();
    const other = await pendingDevice("cd".repeat(32));

    await store.writePending(await pendingDevice("ab".repeat(32)));
    await store.writePending(other);
    await store.writePending(await pendingDevice("ef".repeat(32)));
    await store.removePending("ef".repeat(32));

    await expect(pendingIn(store)).resolves.toHaveLength(2);

    await store.writePaired(await pairedDevice("ab".repeat(32)));

    await expect(pendingIn(store)).resolves.toStrictEqual([other]);
    await expect(pairedIn(store)).resolves.not.toBeNull();
  });

  it("removes the paired device only while it is the one named", async () => {
    const store = memoryPairingStore();
    const other = await pendingDevice("cd".repeat(32));

    await store.writePending(other);
    await store.writePaired(await pairedDevice("ab".repeat(32)));
    await store.removePaired("ef".repeat(32));

    await expect(pairedIn(store)).resolves.not.toBeNull();

    await store.removePaired("ab".repeat(32));

    await expect(pairedIn(store)).resolves.toBeNull();
    await expect(pendingIn(store)).resolves.toStrictEqual([other]);
  });
});

describe("indexedDbPairingStore", () => {
  it("refuses to pair where the browser keeps no keys", async () => {
    const store = indexedDbPairingStore(undefined);

    await expect(store.readPaired()).rejects.toStrictEqual(
      new PairingRefusedError("storageUnavailable"),
    );
  });
});
