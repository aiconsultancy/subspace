import { describe, expect, it } from "vitest";

import { deviceTokenFixture } from "@/test/device-token-fixture.ts";
import {
  children,
  integerBytes,
  oidText,
  readOnly,
} from "@/test/der-reader.ts";

import {
  certificateCommonName,
  certificateDer,
  certificateFingerprint,
  certificatePem,
  createCertificate,
  ecdsaSignatureDer,
} from "./certificate.ts";
import { sha256Hex } from "./encoding.ts";
import { generateDeviceKey } from "./keys.ts";

import type { DerNode } from "@/test/der-reader.ts";
import type { DeviceKey, KeyAlgorithm } from "./keys.ts";

const notBefore = new Date("2026-12-01T09:00:00.000Z");
const notAfter = new Date("2036-12-01T09:00:00.000Z");

async function deviceKey(algorithm: KeyAlgorithm): Promise<DeviceKey> {
  const key = await generateDeviceKey([algorithm]);

  if (!key) throw new Error(`No ${algorithm} key in this runtime.`);

  return key;
}

function nth(nodes: readonly DerNode[], index: number) {
  const node = nodes[index];

  if (!node) throw new Error(`No element ${index}.`);

  return node;
}

/** The parts of a certificate, read back with an independent DER reader. */
function parse(der: Uint8Array<ArrayBuffer>) {
  const certificate = readOnly(der);
  const [tbs, outerAlgorithm, signature] = children(certificate);

  if (!tbs || !outerAlgorithm || !signature)
    throw new Error("Not a certificate.");

  const fields = children(tbs);

  const textOf = (name: DerNode) =>
    new TextDecoder().decode(
      nth(children(nth(children(nth(children(name), 0)), 0)), 1).content,
    );

  return {
    certificate,
    tbs,
    version: nth(children(nth(fields, 0)), 0).content,
    serial: nth(fields, 1),
    innerAlgorithm: oidText(nth(children(nth(fields, 2)), 0)),
    issuer: textOf(nth(fields, 3)),
    validity: children(nth(fields, 4)).map((time) => ({
      tag: time.tag,
      text: new TextDecoder().decode(time.content),
    })),
    subject: textOf(nth(fields, 5)),
    publicKeyInfo: nth(fields, 6).bytes,
    extraFields: fields.length - 7,
    outerAlgorithm: oidText(nth(children(outerAlgorithm), 0)),
    outerAlgorithmParts: children(outerAlgorithm).length,
    signature,
  };
}

function derOf(pem: string) {
  const der = certificateDer(pem);

  if (!der) throw new Error("Not a PEM certificate.");

  return der;
}

/** A copy of `bytes` with one byte changed. */
function tamper(bytes: Uint8Array<ArrayBuffer>, index: number) {
  const copy = bytes.slice();

  copy[index] = ((copy[index] ?? 0) + 1) % 256;

  return copy;
}

const oidOf = {
  EdDSA: "1.3.101.112",
  ES256: "1.2.840.10045.4.3.2",
} as const;

async function created(algorithm: KeyAlgorithm) {
  const key = await deviceKey(algorithm);

  return { key, ...(await createCertificate(key, { notBefore, notAfter })) };
}

/** ECDSA's DER `SEQUENCE { r, s }` back to WebCrypto's 64 bytes. */
function rawEcdsa(signature: Uint8Array<ArrayBuffer>) {
  const [r, s] = children(readOnly(signature));

  if (!r || !s) throw new Error("Not an ECDSA signature.");

  const raw = new Uint8Array(64);

  raw.set(integerBytes(r, 32), 0);
  raw.set(integerBytes(s, 32), 32);

  return raw;
}

describe("the device certificate", () => {
  it("fingerprints the API's fixture certificate as the API does", async () => {
    await expect(
      certificateFingerprint(derOf(deviceTokenFixture.certificate)),
    ).resolves.toBe(deviceTokenFixture.fingerprint);
  });

  it.each(["EdDSA", "ES256"] as const)(
    "is a self-signed v3 %s certificate that parses back",
    async (algorithm) => {
      const { der } = await created(algorithm);

      expect(parse(der)).toMatchObject({
        version: Uint8Array.of(2),
        serial: { tag: 0x02 },
        innerAlgorithm: oidOf[algorithm],
        outerAlgorithm: oidOf[algorithm],
        outerAlgorithmParts: 1,
        issuer: certificateCommonName,
        subject: certificateCommonName,
        validity: [
          { tag: 0x17, text: "261201090000Z" },
          { tag: 0x17, text: "361201090000Z" },
        ],
        extraFields: 0,
        signature: { tag: 0x03 },
      });
    },
  );

  it.each(["EdDSA", "ES256"] as const)(
    "carries the %s key's own public key and a positive serial",
    async (algorithm) => {
      const { der, key } = await created(algorithm);
      const parts = parse(der);

      expect(parts.publicKeyInfo).toStrictEqual(
        new Uint8Array(
          await crypto.subtle.exportKey("spki", key.keyPair.publicKey),
        ),
      );
      expect(parts.serial.content.length).toBeLessThanOrEqual(20);
      expect(parts.serial.content[0]).toBeLessThan(0x80);
      expect(parts.signature.content[0]).toBe(0);
    },
  );

  it("verifies an Ed25519 certificate's signature with its own key", async () => {
    const { der, key } = await created("EdDSA");
    const parts = parse(der);
    const signature = parts.signature.content.slice(1);

    expect(signature).toHaveLength(64);
    await expect(
      crypto.subtle.verify(
        { name: "Ed25519" },
        key.keyPair.publicKey,
        signature,
        parts.tbs.bytes,
      ),
    ).resolves.toBe(true);

    await expect(
      crypto.subtle.verify(
        { name: "Ed25519" },
        key.keyPair.publicKey,
        signature,
        tamper(parts.tbs.bytes, parts.tbs.bytes.length - 1),
      ),
    ).resolves.toBe(false);
  });

  it("verifies an ES256 certificate's DER signature with its own key", async () => {
    const { der, key } = await created("ES256");
    const parts = parse(der);
    const raw = rawEcdsa(parts.signature.content.slice(1));
    const algorithm = { name: "ECDSA", hash: "SHA-256" };

    await expect(
      crypto.subtle.verify(
        algorithm,
        key.keyPair.publicKey,
        raw,
        parts.tbs.bytes,
      ),
    ).resolves.toBe(true);

    await expect(
      crypto.subtle.verify(
        algorithm,
        key.keyPair.publicKey,
        raw,
        tamper(parts.tbs.bytes, 10),
      ),
    ).resolves.toBe(false);
  });

  it("writes an ECDSA signature as two minimal positive integers", () => {
    const raw = new Uint8Array(64);

    raw[0] = 0x80;
    raw[33] = 0x01;

    const parts = children(readOnly(ecdsaSignatureDer(raw)));

    expect(parts.map((part) => part.content.length)).toStrictEqual([33, 31]);
    expect(parts[0]?.content[0]).toBe(0);
  });

  it("is one canonical PEM block of 64-character lines", async () => {
    const { pem, der } = await created("EdDSA");
    const lines = pem.trimEnd().split("\n");

    expect(lines[0]).toBe("-----BEGIN CERTIFICATE-----");
    expect(lines.at(-1)).toBe("-----END CERTIFICATE-----");
    expect(lines.slice(1, -2).every((line) => line.length === 64)).toBe(true);
    expect(lines.at(-2)?.length).toBeLessThanOrEqual(64);
    expect(certificatePem(der)).toBe(pem);
  });

  it("reads its PEM back, fingerprinted as the SHA-256 of its DER", async () => {
    const { pem, der, fingerprint } = await created("EdDSA");

    expect(certificateDer(pem)).toStrictEqual(der);
    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/u);
    await expect(sha256Hex(der)).resolves.toBe(fingerprint);
  });

  it("uses the serial it is given", async () => {
    const created = await createCertificate(await deviceKey("EdDSA"), {
      notBefore,
      notAfter,
      serial: Uint8Array.of(0, 0, 7),
    });

    expect(Array.from(parse(created.der).serial.content)).toStrictEqual([7]);
  });

  it.each([
    ["no block", "MIIB"],
    [
      "two blocks",
      `${deviceTokenFixture.certificate}${deviceTokenFixture.certificate}`,
    ],
    [
      "another label",
      deviceTokenFixture.certificate.replaceAll("CERTIFICATE", "PUBLIC KEY"),
    ],
    [
      "characters outside base64",
      deviceTokenFixture.certificate.replace("MIH", "M*H"),
    ],
  ])("refuses PEM with %s", (_, pem) => {
    expect(certificateDer(pem)).toBeUndefined();
  });
});

describe("the device key", () => {
  it.each(["EdDSA", "ES256"] as const)(
    "is a %s pair whose private half cannot be exported",
    async (algorithm) => {
      const key = await deviceKey(algorithm);

      expect(key.algorithm).toBe(algorithm);
      expect(key.keyPair.privateKey.extractable).toBe(false);
      await expect(
        crypto.subtle.exportKey("pkcs8", key.keyPair.privateKey),
      ).rejects.toThrow(/extractable/u);
    },
  );

  it("prefers Ed25519 and uses only what the API allows", async () => {
    await expect(generateDeviceKey(["ES256", "EdDSA"])).resolves.toMatchObject({
      algorithm: "EdDSA",
    });
    await expect(generateDeviceKey(["ES256"])).resolves.toMatchObject({
      algorithm: "ES256",
    });
    await expect(generateDeviceKey([])).resolves.toBeUndefined();
  });
});
