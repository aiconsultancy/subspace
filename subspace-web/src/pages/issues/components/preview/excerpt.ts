/** The longest excerpt a preview shows, in characters. */
export const excerptLength = 280;

/**
 * The opening of a Markdown description as plain text: code, images, link
 * targets, HTML tags and Markdown marks are dropped, whitespace is folded,
 * and a long text ends at a word with an ellipsis. Empty when nothing is
 * left.
 */
export function plainExcerpt(markdown: string, max = excerptLength) {
  const text = markdown
    .replaceAll(/```[\s\S]*?(?:```|$)/gu, " ")
    .replaceAll(/!\[[^\]]*\]\([^)]*\)/gu, " ")
    .replaceAll(/\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replaceAll(/<[^>]+>/gu, " ")
    .replaceAll(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/gmu, "")
    .replaceAll(/[*_~`]+/gu, "")
    .replaceAll(/\s+/gu, " ")
    .trim();

  if (text.length <= max) return text;

  const cut = text.slice(0, max);
  const space = cut.lastIndexOf(" ");

  return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}
