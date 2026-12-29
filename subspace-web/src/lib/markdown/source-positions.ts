import { imageLabel } from "./image-label.ts";
import {
  alignEscapes,
  alignLines,
  characters,
  cut,
  linesOf,
  plainText,
  rangeOf,
  tableCells,
  whole,
} from "./source-cuts.ts";

import type { Cut, Leaf } from "./source-cuts.ts";
import type { MarkedToken, RendererExtension, Token, Tokens } from "marked";

/**
 * Where the characters of rendered Markdown stand in its source.
 *
 * The parser cuts the source into tokens and keeps the text each was cut
 * from. `placeTokens` follows those cuts down to each piece of shown text,
 * a leaf, and numbers it; the renderer puts the number in the HTML, and
 * `readPositions` takes it out and gives each rendered character its place.
 * So a place is where the parser read a character, and never the result of
 * a search. A leaf that does not line up with its source gets no places.
 */

/** A stretch of text: from `start` up to, and not with, `end`. */
export interface TextRange {
  readonly start: number;
  readonly end: number;
}

/** Emphasis, a link or inline code in the source. */
export interface InlineRange extends TextRange {
  /** The part between its markers that the rendered text shows. */
  readonly shown: TextRange;
}

export interface SourcePositions {
  /** The Markdown with LF line ends, which the places count in. */
  readonly source: string;
  /** The rendered text: the `textContent` of the HTML. */
  readonly text: string;
  /** For each character of `text`, where its source starts; -1 is unknown. */
  readonly from: readonly number[];
  /** For each character of `text`, where its source ends; -1 is unknown. */
  readonly to: readonly number[];
  readonly inline: readonly InlineRange[];
}

/** What `placeTokens` found. */
interface Places {
  readonly leaves: Leaf[];
  readonly inline: InlineRange[];
}

interface BlockPlaces extends Places {
  readonly includeText: boolean;
  readonly codeSources: Map<Token, CodeSource>;
}

/** Where a code token's first line starts and where its container leaves off an ending. */
export interface CodeSource {
  readonly start: number;
  readonly lineEnd: number | undefined;
}

/** The attribute that carries a leaf's number in the HTML until `readPositions` takes it out. */
export const LEAF_ATTRIBUTE = "data-leaf";

/** The language of a code block that the UI draws as a diagram, without its text. */
const DIAGRAM = /^(?:mermaid|mmd)$/iu;

/** The marked extension that renders a numbered leaf. */
export const leafExtension: RendererExtension = {
  name: "leaf",
  renderer({ tokens = [], number }) {
    const html =
      tokens[0]?.type === "code"
        ? this.parser.parse(tokens)
        : this.parser.parseInline(tokens);

    return `<span ${LEAF_ATTRIBUTE}="${String(number)}">${html}</span>`;
  },
};

function leafToken(token: Token, leaf: Leaf, { leaves }: Places): Token {
  leaves.push(leaf);

  return {
    type: "leaf",
    raw: token.raw,
    tokens: [token],
    number: leaves.length - 1,
  };
}

/** Whether the parser itself made the token. The app adds only mentions. */
function isMarkedToken(token: Token): token is MarkedToken {
  return token.type !== "mention";
}

/** The box of a task, which the parser puts in front of the text and source of its item. */
function taskBox(token: Token): string {
  const [first]: readonly Token[] =
    ("tokens" in token ? token.tokens : undefined) ?? [];

  return first?.type === "checkbox" ? first.raw : "";
}

/** The source a token was cut from, without a box the parser put in front of it. */
function rawOf(token: Token): string {
  return token.type === "checkbox"
    ? ""
    : token.raw.slice(taskBox(token).length);
}

/** Gives each token its own part of `source`. The tokens follow each other in it. */
function placeEach(
  tokens: readonly Token[],
  source: Cut | null,
  place: (token: Token, raw: Cut) => Token,
): Token[] {
  let position = 0;
  let aligned = source !== null;

  return tokens.map((token) => {
    const raw = rawOf(token);

    if (source === null || !aligned) return token;

    // The parser may write the space that ends a block as a line end.
    const shown = raw.trimEnd();

    // Between the parts of a quotation it leaves out the line end.
    if (
      !source.text.startsWith(shown, position) &&
      source.text[position] === "\n"
    )
      position += 1;

    aligned = source.text.startsWith(shown, position);

    if (!aligned) return token;

    position += raw.length;

    return place(token, cut(source, position - raw.length, position));
  });
}

/** Notes that `raw` is emphasis, a link or code that shows the leaves from number `first`. */
function noteInline(raw: Cut, first: number, { leaves, inline }: Places) {
  const start = leaves[first]?.from[0] ?? -1;
  const end = leaves.at(-1)?.to.at(-1) ?? -1;

  if (leaves.length > first && start !== -1 && end !== -1)
    inline.push({ ...rangeOf(raw), shown: { start, end } });
}

/** Inline code, without its backticks and the space that may pad them. */
function codespanLeaf({ text }: Tokens.Codespan, raw: Cut): Leaf {
  const padding = (raw.text.length - text.length) / 2;

  return characters(cut(raw, padding, padding + text.length), text);
}

/** The text of a link, or of what stands between two markers, such as `**`. */
function innerCut(
  token: Tokens.Del | Tokens.Em | Tokens.Link | Tokens.Strong,
  raw: Cut,
): Cut | null {
  if (token.type !== "link") {
    const marker = (raw.text.length - token.text.length) / 2;

    return cut(raw, marker, marker + token.text.length);
  }

  // An address on its own has no brackets.
  return alignEscapes(/^[<[]/u.test(raw.text) ? cut(raw, 1) : raw, token.text);
}

function placeInline(
  tokens: readonly Token[],
  source: Cut | null,
  places: Places,
): Token[] {
  return placeEach(tokens, source, (token, raw) => {
    const first = places.leaves.length;

    if (!isMarkedToken(token))
      return leafToken(
        token,
        whole(raw, `@${raw.text.slice(2, raw.text.indexOf("]"))}`),
        places,
      );

    switch (token.type) {
      case "text": {
        return leafToken(token, plainText(raw), places);
      }

      case "html": {
        return leafToken(token, characters(raw), places);
      }

      case "escape": {
        return leafToken(token, whole(raw, token.text), places);
      }

      case "image": {
        return leafToken(token, whole(raw, imageLabel(token.text)), places);
      }

      case "codespan": {
        const leaf = leafToken(token, codespanLeaf(token, raw), places);

        noteInline(raw, first, places);

        return leaf;
      }

      case "del":
      case "em":
      case "link":
      case "strong": {
        const inner = placeInline(token.tokens, innerCut(token, raw), places);

        noteInline(raw, first, places);

        return { ...token, tokens: inner };
      }

      default: {
        return token;
      }
    }
  });
}

function placeCode(token: Tokens.Code, raw: Cut, places: BlockPlaces): Token {
  const start = raw.at.find((at) => at !== -1);

  if (start !== undefined)
    places.codeSources.set(token, { start, lineEnd: raw.lineEnd });

  if (
    !places.includeText ||
    token.text === "" ||
    DIAGRAM.test(token.lang ?? "")
  )
    return token;

  const fenceLines = token.codeBlockStyle === "indented" ? 0 : 1;
  const text = alignLines(raw, token.text, fenceLines);

  return text === null ? token : leafToken(token, characters(text), places);
}

function placeHeading(token: Tokens.Heading, raw: Cut, places: Places): Token {
  const hashes = /^ {0,3}#{1,6}(?!\S)\s*/u.exec(raw.text)?.[0].length;

  return {
    ...token,
    tokens: placeInline(
      token.tokens,
      // Without hashes it is text over a line of `=` or `-`.
      hashes === undefined ? alignLines(raw, token.text) : cut(raw, hashes),
      places,
    ),
  };
}

function placeList(token: Tokens.List, raw: Cut, places: BlockPlaces): Token {
  let position = 0;

  return {
    ...token,
    items: token.items.map((item) => {
      const itemCut = cut(raw, position, position + item.raw.length);

      position += item.raw.length;

      return { ...item, tokens: placeContents(item.tokens, itemCut, places) };
    }),
  };
}

function placeTable(token: Tokens.Table, raw: Cut, places: Places): Token {
  const lines = linesOf(raw);

  const placeRow = (row: readonly Tokens.TableCell[], line = 0) => {
    const cuts = lines[line] === undefined ? [] : tableCells(lines[line]);

    return row.map((cell, index) => ({
      ...cell,
      tokens: placeInline(
        cell.tokens,
        cuts[index] === undefined ? null : alignEscapes(cuts[index], cell.text),
        places,
      ),
    }));
  };

  return {
    ...token,
    header: placeRow(token.header),
    // The line under the header is the row of dashes.
    rows: token.rows.map((row, index) => placeRow(row, index + 2)),
  };
}

/** Places the blocks in a quotation or a list item, whose lines start with a marker or an indent. */
function placeContents(
  tokens: readonly Token[],
  raw: Cut,
  places: BlockPlaces,
  quoteText?: string,
): Token[] {
  let text = "";

  for (const token of tokens) {
    const next = rawOf(token);

    // Between the parts of a quotation the parser leaves out the line end.
    if (
      text !== "" &&
      next !== "" &&
      !text.endsWith("\n") &&
      !next.startsWith("\n")
    )
      text += "\n";

    text += next;
  }

  const contents =
    alignLines(raw, text) ??
    (quoteText === undefined ? null : alignLines(raw, quoteText));

  return placeBlocks(tokens, contents, places);
}

function placeBlocks(
  tokens: readonly Token[],
  source: Cut | null,
  places: BlockPlaces,
): Token[] {
  return placeEach(tokens, source, (token, raw) => {
    if (!isMarkedToken(token)) return token;

    if (
      !places.includeText &&
      token.type !== "blockquote" &&
      token.type !== "list" &&
      token.type !== "code"
    )
      return token;

    switch (token.type) {
      case "blockquote": {
        return {
          ...token,
          tokens: placeContents(token.tokens, raw, places, token.text),
        };
      }

      case "code": {
        return placeCode(token, raw, places);
      }

      case "heading": {
        return placeHeading(token, raw, places);
      }

      case "html": {
        return leafToken(token, characters(raw), places);
      }

      case "list": {
        return placeList(token, raw, places);
      }

      case "paragraph":
      case "text": {
        return {
          ...token,
          tokens: placeInline(
            token.tokens ?? [],
            alignLines(raw, token.text.slice(taskBox(token).length)),
            places,
          ),
        };
      }

      case "table": {
        return placeTable(token, raw, places);
      }

      default: {
        return token;
      }
    }
  });
}

/** Locates code blocks and optionally numbers the text the parser cut from `source`. */
export function placeTokens(
  tokens: readonly Token[],
  source: string,
  { includeText = true }: { readonly includeText?: boolean } = {},
) {
  const places: BlockPlaces = {
    leaves: [],
    inline: [],
    codeSources: new Map(),
    includeText,
  };

  const placed = placeBlocks(
    tokens,
    {
      text: source,
      at: Array.from({ length: source.length }, (_, index) => index),
    },
    places,
  );

  return { ...places, tokens: placed };
}

/**
 * Takes the leaves' numbers out of the rendered HTML, which is then as it
 * would be without them, and gives each character of its text its place.
 */
export function readPositions(
  root: DocumentFragment,
  { leaves, inline }: Places,
  source: string,
): SourcePositions {
  const text = root.textContent;
  const { length } = text;
  const from = Array.from<number>({ length }).fill(-1);
  const to = Array.from<number>({ length }).fill(-1);
  const numbered = root.querySelectorAll(`[${LEAF_ATTRIBUTE}]`);
  const nodes = root.ownerDocument.createTreeWalker(root);
  let position = 0;

  while (nodes.nextNode() !== null) {
    const node = nodes.currentNode;

    if (node instanceof Text) position += node.length;

    if (!(node instanceof Element) || !node.hasAttribute(LEAF_ATTRIBUTE))
      continue;

    const leaf = leaves[Number(node.getAttribute(LEAF_ATTRIBUTE))];

    // The renderer ends code with a line end. Any other difference is a
    // change by the renderer or the sanitiser that the places do not know.
    if (leaf === undefined || !node.textContent.startsWith(leaf.text)) continue;

    for (let index = 0; index < leaf.text.length; index += 1) {
      from[position + index] = leaf.from[index] ?? -1;
      to[position + index] = leaf.to[index] ?? -1;
    }
  }

  for (const element of numbered) element.replaceWith(...element.childNodes);

  root.normalize();

  return { source, text, from, to, inline };
}
