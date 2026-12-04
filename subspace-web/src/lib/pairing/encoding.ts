/** Base64, base64url and hexadecimal for the pairing code. */

const chunkSize = 0x80_00;

/** Standard base64 with padding. */
export function toBase64(bytes: Uint8Array) {
  let binary = "";

  for (let start = 0; start < bytes.length; start += chunkSize)
    binary += String.fromCodePoint(...bytes.subarray(start, start + chunkSize));

  return btoa(binary);
}

/** Unpadded base64url, as JWS uses it. */
export function toBase64Url(bytes: Uint8Array) {
  return toBase64(bytes)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/[=]+$/u, "");
}

/** Bytes from base64 or base64url, padded or not. */
export function fromBase64(text: string) {
  const standard = text.replaceAll("-", "+").replaceAll("_", "/");
  const padded = standard.padEnd(Math.ceil(standard.length / 4) * 4, "=");

  return Uint8Array.from(
    atob(padded),
    (character) => character.codePointAt(0) ?? 0,
  );
}

/** Lower-case hexadecimal, two digits a byte. */
export function toHex(bytes: Uint8Array) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

/** The lower-case hexadecimal SHA-256 of `bytes`. */
export async function sha256Hex(bytes: Uint8Array<ArrayBuffer>) {
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}
