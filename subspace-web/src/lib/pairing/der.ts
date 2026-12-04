/**
 * A small DER encoder for exactly the ASN.1 a self-signed X.509 certificate
 * needs: sequences and sets, positive integers, object identifiers, UTF-8
 * strings, times, bit strings and one explicit context tag. Every value is
 * definite-length and minimal, as DER requires. Arithmetic stands in for
 * bit operations, which the lint rules forbid outside listed files.
 */

/** DER bytes. */
export type Der = Uint8Array<ArrayBuffer>;

const tags = {
  integer: 0x02,
  bitString: 0x03,
  objectIdentifier: 0x06,
  utf8String: 0x0c,
  sequence: 0x30,
  set: 0x31,
  utcTime: 0x17,
  generalizedTime: 0x18,
  contextConstructed: 0xa0,
} as const;

const byteBase = 256;
const shortLengthLimit = 128;
const oidBase = 128;

/** The length octets: one byte below 128, else 0x80 + count, big-endian. */
function lengthOctets(length: number) {
  if (length < shortLengthLimit) return [length];

  const bytes: number[] = [];

  for (let rest = length; rest > 0; rest = Math.floor(rest / byteBase))
    bytes.unshift(rest % byteBase);

  return [shortLengthLimit + bytes.length, ...bytes];
}

/** Concatenates byte arrays. */
export function concatBytes(...parts: readonly Uint8Array[]): Der {
  const size = parts.reduce((sum, part) => sum + part.length, 0);
  const result = new Uint8Array(size);
  let offset = 0;

  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }

  return result;
}

/** One tag-length-value element. */
export function element(tag: number, ...content: readonly Uint8Array[]): Der {
  const body = concatBytes(...content);

  return concatBytes(
    Uint8Array.from([tag, ...lengthOctets(body.length)]),
    body,
  );
}

export function sequence(...content: readonly Uint8Array[]) {
  return element(tags.sequence, ...content);
}

export function set(...content: readonly Uint8Array[]) {
  return element(tags.set, ...content);
}

/** An explicit context-specific tag, `[number]`, around one element. */
export function explicit(number: number, content: Uint8Array) {
  return element(tags.contextConstructed + number, content);
}

/**
 * A non-negative INTEGER from its big-endian magnitude: leading zeros are
 * dropped, and a zero byte is added when the top bit is set, so the value
 * stays positive.
 */
export function unsignedInteger(magnitude: Uint8Array) {
  let start = 0;

  while (start < magnitude.length - 1 && magnitude[start] === 0) start++;

  const trimmed = magnitude.subarray(start);
  const first = trimmed[0] ?? 0;

  const padded =
    first >= shortLengthLimit || trimmed.length === 0
      ? concatBytes(Uint8Array.of(0), trimmed)
      : trimmed;

  return element(tags.integer, padded);
}

/** An OBJECT IDENTIFIER from its dotted form, such as `1.3.101.112`. */
export function objectIdentifier(dotted: string) {
  const arcs = dotted.split(".").map(Number);
  const [first = 0, second = 0, ...rest] = arcs;

  if (arcs.some((arc) => !Number.isSafeInteger(arc) || arc < 0))
    throw new RangeError(`Not an object identifier: ${dotted}`);

  const bytes = [first * 40 + second];

  for (const arc of rest) {
    const chunk = [arc % oidBase];

    for (let value = Math.floor(arc / oidBase); value > 0;) {
      chunk.unshift(oidBase + (value % oidBase));
      value = Math.floor(value / oidBase);
    }

    bytes.push(...chunk);
  }

  return element(tags.objectIdentifier, Uint8Array.from(bytes));
}

export function utf8String(text: string) {
  return element(tags.utf8String, new TextEncoder().encode(text));
}

/** A BIT STRING of whole bytes (no unused bits). */
export function bitString(bytes: Uint8Array) {
  return element(tags.bitString, Uint8Array.of(0), bytes);
}

const utcTimeFirstYear = 1950;
const utcTimeLastYear = 2049;

/**
 * A time as X.509 wants it (RFC 5280, 4.1.2.5): UTCTime `YYMMDDHHMMSSZ`
 * from 1950 to 2049, GeneralizedTime `YYYYMMDDHHMMSSZ` otherwise. Seconds
 * only.
 */
export function time(date: Date) {
  const digits = date
    .toISOString()
    .replaceAll(/[-:T]/gu, "")
    .replace(/\.\d{3}Z$/u, "Z");

  const year = date.getUTCFullYear();

  return year >= utcTimeFirstYear && year <= utcTimeLastYear
    ? element(tags.utcTime, new TextEncoder().encode(digits.slice(2)))
    : element(tags.generalizedTime, new TextEncoder().encode(digits));
}
