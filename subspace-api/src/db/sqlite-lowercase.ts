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
