/**
 * The self-signed X.509 certificate a browser registers when it pairs, in
 * the form the API's Credentials contract asks for: version 3, signed with
 * the device key itself, its public key Ed25519 or P-256, sent as one PEM
 * `CERTIFICATE` block of canonical base64. The API trusts only the key and
 * the fingerprint (the SHA-256 of the DER encoding); the subject, dates and
 * serial are there because X.509 needs them, and no extensions are needed.
 */
import {
  bitString,
  explicit,
  objectIdentifier,
  sequence,
  set,
  time,
  unsignedInteger,
  utf8String,
} from "./der.ts";
import { fromBase64, sha256Hex, toBase64 } from "./encoding.ts";
import { signBytes } from "./keys.ts";

import type { Der } from "./der.ts";
import type { DeviceKey, KeyAlgorithm } from "./keys.ts";

const oids = {
  ed25519: "1.3.101.112",
  ecdsaWithSha256: "1.2.840.10045.4.3.2",
  commonName: "2.5.4.3",
} as const;

/** X.509 version 3 is encoded as 2. */
const version3 = 2;
const serialBytes = 16;
const pemLineLength = 64;
const halfSignature = 32;

/** The certificate's subject and issuer, the same as it is self-signed. */
export const certificateCommonName = "Subspace browser";

export interface Certificate {
  readonly der: Der;
  /** One `CERTIFICATE` block, 64-character lines, ending with a newline. */
  readonly pem: string;
  /** Lower-case hexadecimal SHA-256 of `der`: the credential's identity. */
  readonly fingerprint: string;
}

export interface CertificateOptions {
  readonly notBefore: Date;
  readonly notAfter: Date;
  /** Defaults to 16 random bytes. */
  readonly serial?: Uint8Array;
}

function signatureAlgorithm(algorithm: KeyAlgorithm) {
  return sequence(
    objectIdentifier(
      algorithm === "EdDSA" ? oids.ed25519 : oids.ecdsaWithSha256,
    ),
  );
}

/**
 * An ECDSA signature as X.509 carries it: `SEQUENCE { r INTEGER, s INTEGER }`,
 * from WebCrypto's 64 bytes of R then S.
 */
export function ecdsaSignatureDer(raw: Uint8Array) {
  return sequence(
    unsignedInteger(raw.subarray(0, halfSignature)),
    unsignedInteger(raw.subarray(halfSignature)),
  );
}

function name(commonName: string) {
  return sequence(
    set(sequence(objectIdentifier(oids.commonName), utf8String(commonName))),
  );
}

function randomSerial() {
  const serial = crypto.getRandomValues(new Uint8Array(serialBytes));

  // Positive and at most 20 octets (RFC 5280): keep the top bit clear.
  serial[0] = (serial[0] ?? 0) % 128;

  return serial;
}

/** PEM text for a DER certificate. */
export function certificatePem(der: Uint8Array) {
  const base64 = toBase64(der);
  const lines: string[] = [];

  for (let start = 0; start < base64.length; start += pemLineLength)
    lines.push(base64.slice(start, start + pemLineLength));

  return `-----BEGIN CERTIFICATE-----\n${lines.join("\n")}\n-----END CERTIFICATE-----\n`;
}

/** The credential fingerprint of a DER certificate. */
export async function certificateFingerprint(der: Der) {
  return sha256Hex(der);
}

/** Builds and self-signs the certificate for a device key. */
export async function createCertificate(
  { keyPair, algorithm }: DeviceKey,
  options: CertificateOptions,
): Promise<Certificate> {
  const publicKeyInfo = new Uint8Array(
    await crypto.subtle.exportKey("spki", keyPair.publicKey),
  );

  const algorithmIdentifier = signatureAlgorithm(algorithm);
  const subject = name(certificateCommonName);

  const toBeSigned = sequence(
    explicit(0, unsignedInteger(Uint8Array.of(version3))),
    unsignedInteger(options.serial ?? randomSerial()),
    algorithmIdentifier,
    subject,
    sequence(time(options.notBefore), time(options.notAfter)),
    subject,
    publicKeyInfo,
  );

  const signature = await signBytes(keyPair.privateKey, algorithm, toBeSigned);

  const der = sequence(
    toBeSigned,
    algorithmIdentifier,
    bitString(algorithm === "EdDSA" ? signature : ecdsaSignatureDer(signature)),
  );

  return {
    der,
    pem: certificatePem(der),
    fingerprint: await certificateFingerprint(der),
  };
}

/** The DER bytes of a PEM certificate, or undefined when it is not one block. */
export function certificateDer(pem: string) {
  const match =
    /^-----BEGIN CERTIFICATE-----\r?\n([A-Za-z0-9+/=\r\n]+?)\r?\n-----END CERTIFICATE-----$/u.exec(
      pem.trim(),
    );

  if (!match?.[1]) return;

  try {
    return fromBase64(match[1].replaceAll(/\r?\n/gu, ""));
  } catch {
    return;
  }
}
