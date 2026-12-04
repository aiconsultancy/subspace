/**
 * FxHash from rustc-hash 2, ported to BigInt so the web app picks the same
 * avatar colours as the desktop app. Bit operations are the algorithm, so
 * this file is on the `eslint/no-bitwise` exception list.
 */
const seed1 = 0x24_3f_6a_88_85_a3_08_d3n;
const seed2 = 0x13_19_8a_2e_03_70_73_44n;
const preventZeroCollapse = 0xa4_09_38_22_29_9f_31_d0n;
const multiplier = 0xf1_35_7a_ea_2e_62_a9_c5n;
const mask = 0xff_ff_ff_ff_ff_ff_ff_ffn;

function multiplyMix(left: bigint, right: bigint) {
  const full = left * right;

  return (full & mask) ^ ((full >> 64n) & mask);
}

function littleEndian(bytes: Uint8Array, start: number, length: number) {
  let value = 0n;

  for (let index = length - 1; index >= 0; index--)
    value = (value << 8n) | BigInt(bytes[start + index] ?? 0);

  return value;
}

function hashBytes(bytes: Uint8Array) {
  const { length } = bytes;
  let s0 = seed1;
  let s1 = seed2;

  if (length <= 16) {
    if (length >= 8) {
      s0 ^= littleEndian(bytes, 0, 8);
      s1 ^= littleEndian(bytes, length - 8, 8);
    } else if (length >= 4) {
      s0 ^= littleEndian(bytes, 0, 4);
      s1 ^= littleEndian(bytes, length - 4, 4);
    } else if (length > 0) {
      s0 ^= BigInt(bytes[0] ?? 0);
      s1 ^=
        (BigInt(bytes[length - 1] ?? 0) << 8n) |
        BigInt(bytes[Math.floor(length / 2)] ?? 0);
    }
  } else {
    let offset = 0;

    while (length - 1 - offset >= 16) {
      const x = littleEndian(bytes, offset, 8);
      const y = littleEndian(bytes, offset + 8, 8);
      const mixed = multiplyMix(s0 ^ x, preventZeroCollapse ^ y);

      s0 = s1;
      s1 = mixed;
      offset += 16;
    }

    s0 ^= littleEndian(bytes, length - 16, 8);
    s1 ^= littleEndian(bytes, length - 8, 8);
  }

  return multiplyMix(s0, s1) ^ BigInt(length);
}

function addToHash(hash: bigint, value: bigint) {
  return (((hash + value) & mask) * multiplier) & mask;
}

/**
 * FxHash (rustc-hash 2) of a string, as Rust's `str` hashes it: the bytes,
 * then a 255 terminator byte. Matches the desktop app's avatar colours.
 */
export function fxHashOf(text: string) {
  const bytes = new TextEncoder().encode(text);
  const hash = addToHash(addToHash(0n, hashBytes(bytes)), 255n);

  return ((hash << 26n) | (hash >> 38n)) & mask;
}
