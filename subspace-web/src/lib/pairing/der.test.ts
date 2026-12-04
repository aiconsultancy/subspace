import { describe, expect, it } from "vitest";

import {
  bitString,
  element,
  explicit,
  objectIdentifier,
  sequence,
  set,
  time,
  unsignedInteger,
  utf8String,
} from "./der.ts";
import { toHex } from "./encoding.ts";

describe("DER encoding", () => {
  it("uses one length byte below 128 and long form above", () => {
    expect(toHex(element(0x04, new Uint8Array(3)))).toBe("0403000000");
    expect(toHex(element(0x04, new Uint8Array(127)).subarray(0, 2))).toBe(
      "047f",
    );
    expect(toHex(element(0x04, new Uint8Array(128)).subarray(0, 3))).toBe(
      "048180",
    );
    expect(toHex(element(0x04, new Uint8Array(300)).subarray(0, 4))).toBe(
      "0482012c",
    );
  });

  it.each([
    [[5], "020105"],
    [[0, 0, 5], "020105"],
    [[0x80], "02020080"],
    [[0, 0x80], "02020080"],
    [[0], "020100"],
    [[0x7f, 0xff], "02027fff"],
  ])("encodes the integer %j minimally and positive", (magnitude, hex) => {
    expect(toHex(unsignedInteger(Uint8Array.from(magnitude)))).toBe(hex);
  });

  it.each([
    ["1.3.101.112", "06032b6570"],
    ["1.2.840.10045.4.3.2", "06082a8648ce3d040302"],
    ["2.5.4.3", "0603550403"],
  ])("encodes the object identifier %s", (dotted, hex) => {
    expect(toHex(objectIdentifier(dotted))).toBe(hex);
  });

  it("refuses a malformed object identifier", () => {
    expect(() => objectIdentifier("1.x.3")).toThrow(RangeError);
    expect(() => objectIdentifier("1.-2")).toThrow(RangeError);
  });

  it("uses UTCTime to 2049 and GeneralizedTime after", () => {
    expect(toHex(time(new Date("2026-01-01T00:00:00.000Z")))).toBe(
      `170d${toHex(new TextEncoder().encode("260101000000Z"))}`,
    );
    expect(toHex(time(new Date("2049-12-31T23:59:59.999Z")))).toBe(
      `170d${toHex(new TextEncoder().encode("491231235959Z"))}`,
    );
    expect(toHex(time(new Date("2050-01-01T00:00:00.000Z")))).toBe(
      `180f${toHex(new TextEncoder().encode("20500101000000Z"))}`,
    );
  });

  it("encodes strings, bit strings, sets, sequences and explicit tags", () => {
    expect(toHex(utf8String("é"))).toBe("0c02c3a9");
    expect(toHex(bitString(Uint8Array.of(1, 2)))).toBe("0303000102");
    expect(toHex(set(utf8String("a")))).toBe("31030c0161");
    expect(toHex(sequence(utf8String("a"), utf8String("b")))).toBe(
      "30060c01610c0162",
    );
    expect(toHex(explicit(0, unsignedInteger(Uint8Array.of(2))))).toBe(
      "a003020102",
    );
  });
});
