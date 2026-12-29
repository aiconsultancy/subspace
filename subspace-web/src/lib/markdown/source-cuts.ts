/**
 * Text cut out of a Markdown source that remembers where each character
 * stood, and the few ways the Markdown parser changes text as it cuts it.
 * Each way is checked against the source and gives `null` when the two do
 * not line up: no position is better than a wrong one.
 */

/** Text from the source, with the place of each character; -1 is no place. */
export interface Cut {
  readonly text: string;
  readonly at: readonly number[];
  /** The source line ending excluded from the final line, if any. */
  readonly lineEnd?: number | undefined;
}

/** The text a token shows, with where the source of each character starts and ends. */
export interface Leaf {
  readonly text: string;
  readonly from: readonly number[];
  readonly to: readonly number[];
}

/** A character reference, as the parser reads one. */
const REFERENCE = /&(?:#\d{1,7}|#x[\da-f]{1,6}|\w+);/giu;

/** The part of `piece` from `start` up to, and not with, `end`. */
export function cut(
  piece: Cut,
  start: number,
  end: number = piece.text.length,
): Cut {
  const following = piece.text[end] === "\n" ? piece.at[end] : undefined;

  return {
    text: piece.text.slice(start, end),
    at: piece.at.slice(start, end),
    lineEnd: end >= piece.text.length ? piece.lineEnd : following,
  };
}

/** Where all of `piece` starts and ends in the source. */
export function rangeOf({ at }: Cut) {
  const last = at.at(-1) ?? -1;

  return { start: at[0] ?? -1, end: last === -1 ? -1 : last + 1 };
}

/** The lines of `piece`, each with its line end but for the last. */
export function linesOf(piece: Cut): Cut[] {
  let start = 0;

  return piece.text.split("\n").map((line) => {
    const place = cut(piece, start, start + line.length + 1);

    start += line.length + 1;

    return place;
  });
}

/** `text` for the characters of `piece`, one for one. */
export function characters(piece: Cut, text: string = piece.text): Leaf {
  return {
    text,
    from: piece.at,
    to: piece.at.map((at) => (at === -1 ? -1 : at + 1)),
  };
}

/** `text` for all of `piece` at once, such as `*` for `\*`. */
export function whole(piece: Cut, text: string): Leaf {
  const { start, end } = rangeOf(piece);

  return {
    text,
    from: Array.from({ length: text.length }, () => start),
    to: Array.from({ length: text.length }, () => end),
  };
}

function decoded(reference: string): string {
  const template = document.createElement("template");

  // Only a character reference, such as `&amp;`, gets here.
  template.innerHTML = reference;

  return template.content.textContent;
}

/** Plain text, in which a character reference shows the character it names. */
export function plainText(piece: Cut): Leaf {
  const leaves: Leaf[] = [];
  let last = 0;

  for (const { 0: reference, index } of piece.text.matchAll(REFERENCE)) {
    const end = index + reference.length;

    leaves.push(
      characters(cut(piece, last, index)),
      whole(cut(piece, index, end), decoded(reference)),
    );
    last = end;
  }

  leaves.push(characters(cut(piece, last)));

  return {
    text: leaves.map(({ text }) => text).join(""),
    from: leaves.flatMap(({ from }) => from),
    to: leaves.flatMap(({ to }) => to),
  };
}

/**
 * Places a line the parser took from `outer`. It takes a marker off the
 * start, and changes the space there and around the `>` of a quotation in
 * it, so the rest must be the same, counted from the end.
 */
function alignLine(outer: Cut, inner: string): number[] | null {
  const end = inner.trimEnd().length;
  const shift = outer.text.trimEnd().length - end;
  let first = end;

  while (first > 0 && inner[first - 1] === outer.text[shift + first - 1])
    first -= 1;

  if (/[^\s>]/u.test(inner.slice(0, first))) return null;

  return Array.from({ length: inner.length }, (_, column) =>
    column >= first && inner[column] === outer.text[shift + column]
      ? (outer.at[shift + column] ?? -1)
      : -1,
  );
}

/**
 * Places `inner`, the text of `outer` without what its lines start with: a
 * list item without its indent, a quotation without its `>`. `skipped`
 * lines of `outer` come before the first line of `inner`.
 */
export function alignLines(outer: Cut, inner: string, skipped = 0): Cut | null {
  const lines = linesOf(outer).slice(skipped);
  const at: number[] = [];
  let lineEnd: number | undefined;

  for (const [index, text] of inner.split("\n").entries()) {
    const line = lines[index];
    const places = line === undefined ? null : alignLine(line, text);

    if (places === null) return null;

    if (index > 0) at.push(lines[index - 1]?.at.at(-1) ?? -1);

    for (const place of places) at.push(place);

    lineEnd = line?.text.endsWith("\n") ? line.at.at(-1) : line?.lineEnd;
  }

  return { text: inner, at, lineEnd };
}

/** Places `inner`, the text of `outer` without some of its backslashes. */
export function alignEscapes(outer: Cut, inner: string): Cut | null {
  const at: number[] = [];
  let position = 0;

  for (const character of inner) {
    if (
      outer.text[position] === "\\" &&
      !outer.text.startsWith(character, position)
    )
      position += 1;

    if (!outer.text.startsWith(character, position)) return null;

    const end = position + character.length;

    at.push(...outer.at.slice(position, end));
    position = end;
  }

  return { text: inner, at };
}

/** The cells of a table row, cut at each pipe that no backslash escapes. */
export function tableCells(row: Cut): Cut[] {
  const cells: Cut[] = [];
  let start = 0;

  for (const { 0: found, index } of row.text.matchAll(/\\*\|/gu)) {
    const pipe = index + found.length - 1;

    if ((pipe - index) % 2 === 0) {
      cells.push(cut(row, start, pipe));
      start = pipe + 1;
    }
  }

  cells.push(cut(row, start));

  // A row may start with a pipe, which has no cell before it.
  if (cells[0]?.text.trim() === "") cells.shift();

  return cells.map((cell) => {
    const end = cell.text.trimEnd().length;

    return cut(cell, end - cell.text.trim().length, end);
  });
}
