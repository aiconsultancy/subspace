import { beforeEach, describe, expect, it } from "vitest";

import {
  devicesOf,
  mintSampleInvite,
  sampleInvite,
} from "@/mocks/pairing-state.ts";
import { signedInPerson } from "@/mocks/scope.ts";
import { setAuthMode, setPersona } from "@/mocks/state.ts";
import { server } from "@/test/msw-server.ts";
import {
  claimsOf,
  cutOffAfterRedeem,
  dropRedeem,
  heldRequests,
  loseRedeemAnswer,
  meStatus,
  mockHttp,
  pairedIn,
  pendingIn,
  probeWith,
  refusalOf,
  whileOnline,
} from "@/test/pairing.ts";

import { DevicePairing } from "./device-pairing.ts";
import { noteInviteIssued } from "./issued-invites.ts";
import { memoryPairingStore } from "./store.ts";

import type { PairingHttp } from "./client.ts";
import type { PairingStore } from "./store.ts";

function pairing(store: PairingStore, httpLayer: PairingHttp = mockHttp()) {
  return new DevicePairing({ store, http: httpLayer });
}

async function pairSample(store: PairingStore, httpLayer?: PairingHttp) {
  return pairing(store, httpLayer).pair({ invite: sampleInvite, label: null });
}

/** The mock's record of a device, by fingerprint. */
function recordOf(fingerprint: string) {
  return devicesOf(signedInPerson().id).find(
    (item) => item.fingerprint === fingerprint,
  );
}

async function revokeThroughApi(subject: DevicePairing, credentialId: string) {
  const response = await globalThis.fetch(
    `/api/v1/me/devices/${credentialId}`,
    {
      method: "DELETE",
      headers: { Authorization: `Bearer ${await subject.token()}` },
    },
  );

  return response.status;
}

describe("DevicePairing", () => {
  beforeEach(() => {
    setAuthMode("pairing");
    setPersona("contributor");
  });

  it("pairs with an invite and keeps a non-extractable key", async () => {
    const store = memoryPairingStore();

    const device = await pairing(store).pair({
      invite: sampleInvite,
      label: "Desk laptop",
    });

    expect(device).toMatchObject({
      kind: "paired",
      algorithm: "EdDSA",
      label: "Desk laptop",
      memberId: signedInPerson().id,
      keyPair: { privateKey: { extractable: false } },
    });
    await expect(pairedIn(store)).resolves.toBe(device);
    await expect(pendingIn(store)).resolves.toStrictEqual([]);
  });

  it("signs a fresh token for each request after a restore", async () => {
    const store = memoryPairingStore();
    const device = await pairSample(store);
    const restored = pairing(store);

    await restored.restore();

    const first = await restored.token();
    const second = await restored.token();

    expect(first).not.toBe(second);
    expect(claimsOf(first)).toMatchObject({
      iss: "subspace-device",
      sub: device.fingerprint,
      aud: globalThis.location.origin,
    });
    await expect(meStatus(first)).resolves.toBe(200);
  });

  it("uses ES256 when the API allows nothing else", async () => {
    server.use(probeWith({ algorithms: ["ES256"] }));

    const device = await pairing(memoryPairingStore()).pair({
      invite: mintSampleInvite(),
      label: null,
    });

    expect(device.algorithm).toBe("ES256");
    expect(recordOf(device.fingerprint)).toMatchObject({ algorithm: "ES256" });
  });

  it("dates tokens by the API's clock", async () => {
    server.use(
      probeWith(
        { algorithms: ["EdDSA"] },
        { Date: new Date(Date.now() + 120_000).toUTCString() },
      ),
    );

    const subject = pairing(memoryPairingStore());

    await subject.pair({ invite: sampleInvite, label: null });

    const { iat, exp } = claimsOf(await subject.token());
    const ahead = Number(iat) - Math.floor(Date.now() / 1000);

    expect(ahead).toBeGreaterThanOrEqual(118);
    expect(ahead).toBeLessThanOrEqual(122);
    expect(Number(exp) - Number(iat)).toBe(180);
  });

  it("drops the key when the API refuses the invite", async () => {
    await pairSample(memoryPairingStore());

    const other = memoryPairingStore();

    await expect(refusalOf(pairSample(other))).resolves.toBe("inviteUnusable");
    await expect(pendingIn(other)).resolves.toStrictEqual([]);
    await expect(pairedIn(other)).resolves.toBeNull();
  });

  it("refuses when this API does not pair", async () => {
    setAuthMode("dev");

    await expect(refusalOf(pairSample(memoryPairingStore()))).resolves.toBe(
      "unavailable",
    );
  });

  it("adopts the key through /me when the redemption's answer is lost", async () => {
    const store = memoryPairingStore();
    const device = await pairSample(store, mockHttp(loseRedeemAnswer));

    expect(device.memberId).toBe(signedInPerson().id);
    expect(device.credentialId).toBe(recordOf(device.fingerprint)?.id);
    await expect(pendingIn(store)).resolves.toStrictEqual([]);
  });

  it("keeps the key when nothing answers, without the invite", async () => {
    const store = memoryPairingStore();

    await expect(
      refusalOf(pairSample(store, mockHttp(dropRedeem))),
    ).resolves.toBe("unconfirmed");

    const [pending] = await pendingIn(store);

    expect(pending?.inviteHash).toMatch(/^[0-9a-f]{64}$/u);
    expect(JSON.stringify(pending)).not.toContain(sampleInvite);
  });

  it("retries the same invite with the same key", async () => {
    const store = memoryPairingStore();

    await refusalOf(pairSample(store, mockHttp(dropRedeem)));

    const [pending] = await pendingIn(store);
    const device = await pairSample(store);

    expect(device.fingerprint).toBe(pending?.fingerprint);
  });

  it("confirms a pending key when its own invite is typed again", async () => {
    const store = memoryPairingStore();

    await expect(
      refusalOf(pairSample(store, mockHttp(cutOffAfterRedeem))),
    ).resolves.toBe("unconfirmed");

    const [pending] = await pendingIn(store);

    await expect(pairing(store).restore()).resolves.toBeNull();
    await expect(pendingIn(store)).resolves.toStrictEqual([pending]);

    await expect(pairSample(store)).resolves.toMatchObject({
      kind: "paired",
      fingerprint: pending?.fingerprint,
      memberId: signedInPerson().id,
    });
    await expect(pendingIn(store)).resolves.toStrictEqual([]);
  });

  it("never adopts the pending key of another invite", async () => {
    const store = memoryPairingStore();

    // One person's redemption commits, but its answer never arrives.
    await refusalOf(pairSample(store, mockHttp(cutOffAfterRedeem)));

    const [earlier] = await pendingIn(store);

    // Someone else pairs the same browser with their own invite.
    setPersona("viewer");

    const device = await pairing(store).pair({
      invite: mintSampleInvite(),
      label: null,
    });

    expect(device.fingerprint).not.toBe(earlier?.fingerprint);
    expect(recordOf(device.fingerprint)?.memberId).toBe(signedInPerson().id);
    await expect(pendingIn(store)).resolves.toStrictEqual([earlier]);
  });

  it("keeps a pending key the API does not know yet", async () => {
    const store = memoryPairingStore();

    await refusalOf(pairSample(store, mockHttp(dropRedeem)));

    await expect(pairing(store).restore()).resolves.toBeNull();
    await expect(pendingIn(store)).resolves.toHaveLength(1);
  });

  it("is refused once its device is revoked", async () => {
    const subject = pairing(memoryPairingStore());
    const device = await subject.pair({ invite: sampleInvite, label: null });

    await expect(
      revokeThroughApi(subject, String(device.credentialId)),
    ).resolves.toBe(200);
    await expect(meStatus(await subject.token())).resolves.toBe(401);
  });
});

describe("DevicePairing sign-out", () => {
  beforeEach(() => {
    setAuthMode("pairing");
  });

  async function signOutAs(persona: "admin" | "contributor") {
    setPersona(persona);

    const store = memoryPairingStore();
    const subject = pairing(store);
    const device = await subject.pair({ invite: sampleInvite, label: null });

    await subject.signOut();

    return { store, record: recordOf(device.fingerprint) };
  }

  it("revokes a member's device and forgets the key", async () => {
    const { store, record } = await signOutAs("contributor");

    expect(record?.revokedAt).toStrictEqual(expect.any(String));
    await expect(pairedIn(store)).resolves.toBeNull();
  });

  it("keeps an administrator's device, whose revocation would cascade", async () => {
    const { store, record } = await signOutAs("admin");

    expect(record?.revokedAt).toBeNull();
    await expect(pairedIn(store)).resolves.toBeNull();
  });

  it("keeps the device while an invite issued here may be pending", async () => {
    noteInviteIssued(new Date(Date.now() + 60_000).toISOString());

    const { record } = await signOutAs("contributor");

    expect(record?.revokedAt).toBeNull();
  });

  it("forgets the key even when the API cannot be reached", async () => {
    setPersona("contributor");

    const store = memoryPairingStore();
    let online = true;
    const subject = pairing(store, mockHttp(whileOnline(() => online)));

    await subject.pair({ invite: sampleInvite, label: null });
    online = false;
    await subject.signOut();

    await expect(pairedIn(store)).resolves.toBeNull();
    expect(subject.current()).toBeNull();
  });

  it("leaves the key another tab saved while it waited for the API", async () => {
    setPersona("contributor");

    const store = memoryPairingStore();
    const slowApi = heldRequests();
    const here = pairing(store, mockHttp(slowApi.intercept));

    await here.pair({ invite: sampleInvite, label: null });
    slowApi.hold();

    const signingOut = here.signOut();

    // Meanwhile another tab pairs this browser again with a new invite.
    const there = await pairing(store).pair({
      invite: mintSampleInvite(),
      label: null,
    });

    slowApi.release();
    await signingOut;

    await expect(pairedIn(store)).resolves.toMatchObject({
      fingerprint: there.fingerprint,
    });
  });

  it("keeps the pending keys of other invites", async () => {
    setPersona("contributor");

    const store = memoryPairingStore();

    await refusalOf(pairSample(store, mockHttp(dropRedeem)));

    const pending = await pendingIn(store);
    const subject = pairing(store);

    await subject.pair({ invite: mintSampleInvite(), label: null });
    await subject.signOut();

    await expect(pairedIn(store)).resolves.toBeNull();
    await expect(pendingIn(store)).resolves.toStrictEqual(pending);
  });
});
