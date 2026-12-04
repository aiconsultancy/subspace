import { describe, expect, it } from "vitest";

import { deviceTokenFixture } from "@/test/device-token-fixture.ts";

import {
  readDeviceTokenProfile,
  readPairingCapabilities,
  signDeviceToken,
  tokenLifetimeSeconds,
} from "./device-token.ts";
import { fromBase64 } from "./encoding.ts";
import { generateDeviceKey } from "./keys.ts";

import type { DeviceTokenProfile } from "./device-token.ts";

const profile: DeviceTokenProfile = {
  type: "subspace-device+jwt",
  issuer: "subspace-device",
  audience: deviceTokenFixture.audience,
  algorithms: ["EdDSA", "ES256"],
  maxLifetimeSeconds: 300,
  clockToleranceSeconds: 5,
};

function decodePart(part: string): unknown {
  return JSON.parse(new TextDecoder().decode(fromBase64(part)));
}

/** A token's three parts. */
function partsOf(token: string) {
  const [header = "", claims = "", signature = ""] = token.split(".");

  return { header, claims, signature };
}

async function es256Key() {
  const key = await generateDeviceKey(["ES256"]);

  if (!key) throw new Error("No ES256 key in this runtime.");

  return key;
}

const ecdsa = { name: "ECDSA", hash: "SHA-256" };

async function fixtureKey() {
  return crypto.subtle.importKey(
    "jwk",
    { ...deviceTokenFixture.privateKeyJwk },
    { name: "Ed25519" },
    false,
    ["sign"],
  );
}

describe("signDeviceToken", () => {
  it("reproduces the API's fixture token exactly", async () => {
    const token = await signDeviceToken({
      privateKey: await fixtureKey(),
      algorithm: "EdDSA",
      fingerprint: deviceTokenFixture.fingerprint,
      profile,
      issuedAt: deviceTokenFixture.issuedAt,
      lifetimeSeconds: deviceTokenFixture.lifetimeSeconds,
      jti: deviceTokenFixture.jti,
    });

    const { header, claims, signature } = partsOf(token);
    const text = (part: string) => new TextDecoder().decode(fromBase64(part));

    expect(text(header)).toBe(deviceTokenFixture.tokenHeaderJson);
    expect(text(claims)).toBe(deviceTokenFixture.tokenClaimsJson);
    expect(signature).toBe(deviceTokenFixture.tokenSignature);
  });

  it("signs an ES256 token with the contract's header and claims", async () => {
    const key = await es256Key();

    const token = await signDeviceToken({
      privateKey: key.keyPair.privateKey,
      algorithm: "ES256",
      fingerprint: "ab".repeat(32),
      profile,
      issuedAt: 1_800_000_000,
      lifetimeSeconds: 180,
    });

    const { header, claims } = partsOf(token);

    expect(decodePart(header)).toStrictEqual({
      alg: "ES256",
      typ: "subspace-device+jwt",
      kid: "ab".repeat(32),
    });
    expect(decodePart(claims)).toStrictEqual({
      iss: "subspace-device",
      sub: "ab".repeat(32),
      aud: deviceTokenFixture.audience,
      iat: 1_800_000_000,
      exp: 1_800_000_180,
      jti: expect.stringMatching(/^[0-9a-f-]{36}$/u),
    });
  });

  it("signs ES256 as raw R and S that WebCrypto verifies, and not once tampered", async () => {
    const key = await es256Key();

    const { header, claims, signature } = partsOf(
      await signDeviceToken({
        privateKey: key.keyPair.privateKey,
        algorithm: "ES256",
        fingerprint: "ab".repeat(32),
        profile,
        issuedAt: 1_800_000_000,
        lifetimeSeconds: 180,
      }),
    );

    const raw = fromBase64(signature);
    const encode = (text: string) => new TextEncoder().encode(text);

    expect(raw).toHaveLength(64);
    await expect(
      crypto.subtle.verify(
        ecdsa,
        key.keyPair.publicKey,
        raw,
        encode(`${header}.${claims}`),
      ),
    ).resolves.toBe(true);
    await expect(
      crypto.subtle.verify(
        ecdsa,
        key.keyPair.publicKey,
        raw,
        encode(`${header}.${claims}x`),
      ),
    ).resolves.toBe(false);
  });

  it("gives every token its own jti", async () => {
    const privateKey = await fixtureKey();

    const input = {
      privateKey,
      algorithm: "EdDSA" as const,
      fingerprint: deviceTokenFixture.fingerprint,
      profile,
      issuedAt: deviceTokenFixture.issuedAt,
      lifetimeSeconds: 180,
    };

    const [first, second] = await Promise.all([
      signDeviceToken(input),
      signDeviceToken(input),
    ]);

    expect(first).not.toBe(second);
  });
});

describe("tokenLifetimeSeconds", () => {
  it.each([
    [300, 180],
    [600, 180],
    [200, 140],
    [60, 30],
  ])("keeps a minute below a maximum of %d s", (maximum, expected) => {
    expect(
      tokenLifetimeSeconds({ ...profile, maxLifetimeSeconds: maximum }),
    ).toBe(expected);
  });
});

describe("readPairingCapabilities", () => {
  const probe = {
    enabled: true,
    inviteVersion: "spair1",
    redeemPath: "/api/v1/pairing/redeem",
    deviceToken: profile,
  };

  it("reads an enabled probe", () => {
    expect(readPairingCapabilities(probe)).toStrictEqual(probe);
  });

  it("keeps only the algorithms this app knows", () => {
    expect(
      readPairingCapabilities({
        ...probe,
        deviceToken: { ...profile, algorithms: ["RS256", "ES256"] },
      })?.deviceToken?.algorithms,
    ).toStrictEqual(["ES256"]);
  });

  it("reads a disabled probe", () => {
    expect(readPairingCapabilities({ ...probe, enabled: false })).toStrictEqual(
      { ...probe, enabled: false, deviceToken: null },
    );
  });

  it.each([
    ["another invite version", { ...probe, inviteVersion: "spair2" }],
    ["another redeem path", { ...probe, redeemPath: "/elsewhere" }],
    [
      "no known algorithm",
      { ...probe, deviceToken: { ...profile, algorithms: ["RS256"] } },
    ],
    [
      "another token type",
      { ...probe, deviceToken: { ...profile, type: "JWT" } },
    ],
    ["no audience", { ...probe, deviceToken: { ...profile, audience: "" } }],
    ["not an object", "pairing"],
  ])("refuses %s", (_, body) => {
    expect(readPairingCapabilities(body)).toBeUndefined();
  });

  it("reads a stored profile", () => {
    expect(readDeviceTokenProfile(profile)).toStrictEqual(profile);
    expect(
      readDeviceTokenProfile({ ...profile, maxLifetimeSeconds: 10 }),
    ).toBeUndefined();
  });
});
