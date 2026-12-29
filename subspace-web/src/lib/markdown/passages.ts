import type { SourcePositions, TextRange } from "./source-positions.ts";

/**
 * Passages of a document's Markdown, as the API stores them: the exact
 * Markdown, with the text on both sides that tells it apart. The API takes
 * a passage only when the three together are in the text exactly once.
 */

export interface Passage {
  readonly quote: string;
  readonly before: string;
  readonly after: string;
}

/**
 * Why selected text cannot be a passage: it holds nothing the source has,
 * as in part of a diagram; it is longer than the API takes; or the same
 * text, with the same text around it, is there twice.
 */
export type PassageProblem = "long" | "repeated" | "unplaced";

/** The longest quote the API takes, in UTF-16 code units. */
const MAX_QUOTE = 10_000;

/** The most text on each side that the API takes, in UTF-16 code units. */
const MAX_CONTEXT = 200;

/**
 * A document's text with the line ends that the API gives it before it looks
 * for a passage. Every place in a passage's source counts in this text.
 */
export function passageSource(content: string) {
  return content.replaceAll(/\r\n?/gu, "\n");
}

/** Whether `index` falls between the two halves of one character, such as an emoji. */
function splitsCharacter(text: string, index: number): boolean {
  return (text.codePointAt(index - 1) ?? 0) > 0xff_ff;
}

/** `range` with the markers of emphasis, links and code that it holds and goes beyond. */
function withMarkers({ inline }: SourcePositions, range: TextRange): TextRange {
  const held = inline.filter(
    ({ shown }) =>
      range.start <= shown.start &&
      shown.end <= range.end &&
      (range.start < shown.start || shown.end < range.end),
  );

  return {
    start: Math.min(range.start, ...held.map(({ start }) => start)),
    end: Math.max(range.end, ...held.map(({ end }) => end)),
  };
}

/** The source of the rendered text in `selected`, without space at its ends. */
function sourceOf(
  positions: SourcePositions,
  selected: TextRange,
): TextRange | null {
  const text = positions.text.slice(selected.start, selected.end);
  const first = selected.start + (text.length - text.trimStart().length);
  const last = selected.start + text.trimEnd().length - 1;
  const start = positions.from[first] ?? -1;
  const end = positions.to[last] ?? -1;

  if (last < first || start === -1 || end === -1) return null;

  return withMarkers(positions, {
    start: splitsCharacter(positions.source, start) ? start - 1 : start,
    end: splitsCharacter(positions.source, end) ? end + 1 : end,
  });
}

/** The passage for the rendered text in `selected`, or why there is none. */
export function passageOf(
  positions: SourcePositions,
  selected: TextRange,
): Passage | PassageProblem {
  const range = sourceOf(positions, selected);
  const { source } = positions;

  if (range === null) return "unplaced";

  return sourcePassage(source, range);
}

/** A selection of the Markdown source itself, as in a review. */
export function sourcePassage(
  source: string,
  range: TextRange,
): Passage | PassageProblem {
  if (
    splitsCharacter(source, range.start) ||
    splitsCharacter(source, range.end)
  )
    return "unplaced";

  if (range.end - range.start > MAX_QUOTE) return "long";

  let contextStart = Math.max(0, range.start - MAX_CONTEXT);
  let contextEnd = Math.min(source.length, range.end + MAX_CONTEXT);

  if (splitsCharacter(source, contextStart)) contextStart += 1;

  if (splitsCharacter(source, contextEnd)) contextEnd -= 1;

  const all = source.slice(contextStart, contextEnd);

  if (source.indexOf(all) !== source.lastIndexOf(all)) return "repeated";

  return {
    quote: source.slice(range.start, range.end),
    before: source.slice(contextStart, range.start),
    after: source.slice(range.end, contextEnd),
  };
}

/** Every place where `text` holds `part`, from the first. */
function* placesOf(text: string, part: string) {
  let place = text.indexOf(part);

  while (place !== -1) {
    yield place;
    place = text.indexOf(part, place + 1);
  }
}

/**
 * Finds a stored passage in the source as it is now, in the order the API
 * documents: with the text around it, else the quote when it is there once.
 * `at` gives what stands at a place, or `null` where a place does not count,
 * such as one that the rendered text does not show. `null` means the passage
 * is gone.
 */
export function findPassage<Place>(
  source: string,
  { quote, before, after }: Passage,
  at: (range: TextRange) => Place | null,
): Place | null {
  const placeAt = (start: number) => at({ start, end: start + quote.length });

  for (const start of placesOf(source, before + quote + after)) {
    const place = placeAt(start + before.length);

    if (place !== null) return place;
  }

  let only: Place | null = null;

  for (const start of placesOf(source, quote)) {
    const place = placeAt(start);

    if (place === null) continue;

    if (only !== null) return null;

    only = place;
  }

  return only;
}

/**
 * The rendered text that shows any of `range` of the source, without space at
 * its ends, or `null` when none does.
 */
export function renderedRange(
  { text, from, to }: SourcePositions,
  range: TextRange,
): TextRange | null {
  const shows = (index: number) => /\S/u.test(text.charAt(index));

  const start = to.findIndex((end, at) => end > range.start && shows(at));

  const last = from.findLastIndex(
    (place, at) => place !== -1 && place < range.end && shows(at),
  );

  return start === -1 || last < start ? null : { start, end: last + 1 };
}
