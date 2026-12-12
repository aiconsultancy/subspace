/** The longest excerpt a preview shows, in characters. */
export const excerptLength = 280;

/**
 * The opening of a Markdown description as plain text: code, images, link
 * targets, HTML tags and Markdown marks are dropped (underscores only at
 * word edges), whitespace is folded, and a long text ends at a word with an
 * ellipsis. Empty when nothing is left.
 */
export function plainExcerpt(markdown: string, max = excerptLength) {
  const text = markdown
    .replaceAll(/```[\s\S]*?(?:```|$)/gu, " ")
    .replaceAll(/!\[[^\]]*\]\([^)]*\)/gu, " ")
    .replaceAll(/\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replaceAll(/<[^>]+>/gu, " ")
    .replaceAll(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/gmu, "")
    // Asterisks, tildes and backticks anywhere (re**run**); underscores
    // only at a word's edges, so snake_case stays whole.
    .replaceAll(/[*~`]+/gu, "")
    .replaceAll(/(^|[^\p{L}\p{N}])_+/gu, "$1")
    .replaceAll(/_+(?=[^\p{L}\p{N}]|$)/gu, "")
    .replaceAll(/\s+/gu, " ")
    .trim();

  if (text.length <= max) return text;

  const cut = text.slice(0, max);
  const space = cut.lastIndexOf(" ");

  return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}
