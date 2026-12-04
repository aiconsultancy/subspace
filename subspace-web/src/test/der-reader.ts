/**
 * A DER reader for tests: enough to take a certificate apart again and
 * check what the encoder wrote. Not used by the app.
 */

export interface DerNode {
  readonly tag: number;
  /** The whole element: tag, length and content. */
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly content: Uint8Array<ArrayBuffer>;
}

/** Reads one element at `offset`; throws on anything malformed. */
export function readElement(bytes: Uint8Array<ArrayBuffer>, offset = 0) {
  const tag = bytes[offset];
  const first = bytes[offset + 1];

  if (tag === undefined || first === undefined)
    throw new RangeError("Truncated DER element.");

  let length = first;
  let header = 2;

  if (first >= 0x80) {
    const count = first - 0x80;

    if (count === 0 || count > 4) throw new RangeError("Bad DER length.");

    length = 0;

    for (let index = 0; index < count; index++)
      length = length * 256 + (bytes[offset + 2 + index] ?? 0);

    if (length < 0x80) throw new RangeError("DER length is not minimal.");

    header += count;
  }

  const end = offset + header + length;

  if (end > bytes.length) throw new RangeError("DER element overruns.");

  const node: DerNode = {
    tag,
    bytes: bytes.slice(offset, end),
    content: bytes.slice(offset + header, end),
  };

  return { node, next: end };
}

/** Reads exactly one element filling `bytes`. */
export function readOnly(bytes: Uint8Array<ArrayBuffer>) {
  const { node, next } = readElement(bytes);

  if (next !== bytes.length) throw new RangeError("Trailing bytes after DER.");

  return node;
}

/** The children of a constructed element. */
export function children(node: DerNode) {
  const result: DerNode[] = [];

  for (let offset = 0; offset < node.content.length;) {
    const { node: child, next } = readElement(node.content, offset);

    result.push(child);
    offset = next;
  }

  return result;
}

/** The dotted form of an OBJECT IDENTIFIER's content. */
export function oidText(node: DerNode) {
  const [first = 0, ...rest] = node.content;
  const arcs = [Math.floor(first / 40), first % 40];
  let value = 0;

  for (const byte of rest) {
    value = value * 128 + (byte % 128);

    if (byte < 0x80) {
      arcs.push(value);
      value = 0;
    }
  }

  return arcs.join(".");
}

/** A positive INTEGER's magnitude, `width` bytes, big-endian. */
export function integerBytes(node: DerNode, width: number) {
  const trimmed = node.content[0] === 0 ? node.content.slice(1) : node.content;
  const result = new Uint8Array(width);

  result.set(trimmed, width - trimmed.length);

  return result;
}
