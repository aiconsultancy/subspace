/**
 * The browser's device key: a WebCrypto key pair whose private half can
 * never be exported. Ed25519 (JWS `EdDSA`) when the browser has it, ECDSA
 * on P-256 (`ES256`) otherwise, and only an algorithm the API lists.
 */

/** The JWS names of the key algorithms the API accepts. */
export type KeyAlgorithm = "EdDSA" | "ES256";

/** In order of preference: Ed25519 is what every client implements. */
export const keyAlgorithms: readonly KeyAlgorithm[] = ["EdDSA", "ES256"];

export interface DeviceKey {
  readonly keyPair: CryptoKeyPair;
  readonly algorithm: KeyAlgorithm;
}

export function isKeyAlgorithm(value: unknown): value is KeyAlgorithm {
  return keyAlgorithms.some((algorithm) => algorithm === value);
}

async function generate(algorithm: KeyAlgorithm): Promise<CryptoKeyPair> {
  return algorithm === "EdDSA"
    ? crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"])
    : crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, [
        "sign",
        "verify",
      ]);
}

/**
 * A new non-extractable key pair with the first algorithm, in our order of
 * preference, that the API allows and this browser can make. Undefined when
 * there is none.
 */
export async function generateDeviceKey(
  allowed: readonly KeyAlgorithm[],
): Promise<DeviceKey | undefined> {
  return firstUsable(
    keyAlgorithms.filter((algorithm) => allowed.includes(algorithm)),
  );
}

/** Tries each algorithm in turn; the next only when one fails. */
async function firstUsable(
  candidates: readonly KeyAlgorithm[],
): Promise<DeviceKey | undefined> {
  const [algorithm, ...rest] = candidates;

  if (algorithm === undefined) return;

  try {
    return { keyPair: await generate(algorithm), algorithm };
  } catch {
    // This browser cannot make this kind of key.
    return firstUsable(rest);
  }
}

/**
 * Signs `data`. Both algorithms give 64 bytes: Ed25519's signature, or
 * ECDSA's R and S as WebCrypto returns them (IEEE P1363), which is the form
 * JWS uses for ES256.
 */
export async function signBytes(
  privateKey: CryptoKey,
  algorithm: KeyAlgorithm,
  data: Uint8Array<ArrayBuffer>,
) {
  const signature =
    algorithm === "EdDSA"
      ? await crypto.subtle.sign({ name: "Ed25519" }, privateKey, data)
      : await crypto.subtle.sign(
          { name: "ECDSA", hash: "SHA-256" },
          privateKey,
          data,
        );

  return new Uint8Array(signature);
}
