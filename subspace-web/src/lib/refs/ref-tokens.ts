import { findRefs } from "./ref-pattern.ts";

import type { RefMatch, RefPattern } from "./ref-pattern.ts";

/**
 * Cuts text into plain runs and keys, for a component that renders text
 * with tiles. The brackets and quotes that open straight before a key, and
 * the closing brackets, quotes and punctuation straight after it, belong to
 * the key's token: render them with the tile in one span that does not
 * wrap, so a line never starts with `),` or ends with `(`.
 */

/** Plain text, or a key with the punctuation that touches it. */
export type RefToken =
  | { readonly type: "text"; readonly text: string }
  | {
      readonly type: "ref";
      readonly ref: RefMatch;
      /** Opening brackets and quotes written straight before the key. */
      readonly before: string;
      /** Closing brackets, quotes and punctuation written straight after it. */
      readonly after: string;
    };

/** Opening brackets and quotes at the end of the text before a key. */
const OPENING = /[([{“‘«"']+$/u;

/** Closing brackets, quotes and punctuation at the start of the text after a key. */
const CLOSING = /^[)\]}”’»"'.,:;!?…]+/u;

/** The opening punctuation at the end of `text`. */
export function openingPunctuation(text: string): string {
  return OPENING.exec(text)?.[0] ?? "";
}

/** The closing punctuation at the start of `text`. */
export function closingPunctuation(text: string): string {
  return CLOSING.exec(text)?.[0] ?? "";
}

/**
 * The text as plain runs and keys. Joining every text, and every key's
 * `before`, `label` and `after`, gives the text back.
 */
export function tokeniseRefs(
  text: string,
  pattern: RefPattern | null,
): RefToken[] {
  const matches = findRefs(text, pattern);

  if (matches.length === 0) return text === "" ? [] : [{ type: "text", text }];

  const tokens: RefToken[] = [];
  let at = 0;

  for (const [position, ref] of matches.entries()) {
    const end = ref.index + ref.label.length;
    const next = matches[position + 1]?.index ?? text.length;
    const before = openingPunctuation(text.slice(at, ref.index));
    const after = closingPunctuation(text.slice(end, next));
    const start = ref.index - before.length;

    if (start > at) tokens.push({ type: "text", text: text.slice(at, start) });

    tokens.push({ type: "ref", ref, before, after });
    at = end + after.length;
  }

  if (at < text.length) tokens.push({ type: "text", text: text.slice(at) });

  return tokens;
}
