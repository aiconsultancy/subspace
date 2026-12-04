import { describe, expect, it } from "vitest";

import {
  fromBase64,
  sha256Hex,
  toBase64,
  toBase64Url,
  toHex,
} from "./encoding.ts";

describe("pairing encodings", () => {
  it("writes base64 with padding and base64url without", () => {
    const bytes = Uint8Array.of(0xfb, 0xff, 0xbf, 0x01);

    expect(toBase64(bytes)).toBe("+/+/AQ==");
    expect(toBase64Url(bytes)).toBe("-_-_AQ");
  });

  it("reads both forms back, padded or not", () => {
    const bytes = Uint8Array.of(0xfb, 0xff, 0xbf, 0x01);

    expect(fromBase64("+/+/AQ==")).toStrictEqual(bytes);
    expect(fromBase64("-_-_AQ")).toStrictEqual(bytes);
  });

  it("round-trips large inputs", () => {
    const bytes = Uint8Array.from(
      { length: 70_000 },
      (_, index) => index % 251,
    );

    expect(fromBase64(toBase64(bytes))).toStrictEqual(bytes);
  });

  it("writes lower-case hexadecimal and SHA-256", async () => {
    expect(toHex(Uint8Array.of(0, 15, 255))).toBe("000fff");
    await expect(sha256Hex(new TextEncoder().encode("abc"))).resolves.toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});
