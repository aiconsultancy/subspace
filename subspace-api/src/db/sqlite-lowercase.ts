import { lowercaseRanges } from "./alpine-lower-data";

const lowercase = new Map<number, string>();
for (const [first, last, step, delta] of lowercaseRanges) {
  for (let point = first; point <= last; point += step) {
    lowercase.set(point, String.fromCodePoint(point + delta));
  }
}

/** Match the pinned Alpine PostgreSQL image's `lower()` without normalising text. */
export function sqliteComparisonKey(text: string): string {
  let key = "";
  for (const letter of text) key += lowercase.get(letter.codePointAt(0)!) ?? letter;
  return key;
}

const uppercaseVariants = Map.groupBy(lowercase.keys(), (point) => lowercase.get(point)!);

/** Only these non-ASCII characters can fold to a letter in the comparison key. */
export function nonAsciiVariants(needle: string): string {
  let variants = "";
  for (const letter of new Set(needle)) {
    for (const point of uppercaseVariants.get(letter) ?? []) {
      if (point > 0x7f) variants += String.fromCodePoint(point);
    }
  }
  return variants;
}

/** Match a lower-case literal substring in text that has no stored comparison key. */
export function sqliteComparisonGlob(needle: string): string | null {
  let pattern = "*";
  for (const letter of needle) {
    // A character that itself lower-cases cannot occur in a comparison key.
    const point = letter.codePointAt(0)!;
    const variants = uppercaseVariants.get(letter);
    const characters =
      (lowercase.has(point) ? "" : letter) + String.fromCodePoint(...(variants ?? []));
    if (!characters) return null;
    if (variants || letter === "[" || letter === "*" || letter === "?") {
      pattern += `[${characters}]`;
    } else {
      pattern += characters;
    }
  }
  return pattern + "*";
}
