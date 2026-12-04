import { findRefs } from "./ref-pattern.ts";
import { closingPunctuation, openingPunctuation } from "./ref-tokens.ts";

import type { RefMatch, RefPattern } from "./ref-pattern.ts";

/**
 * Puts tiles in place of the keys in a DOM tree's text, such as rendered
 * Markdown. Only text nodes change, through DOM calls, so text can never
 * become markup. Keys inside the skipped elements stay text.
 */

/**
 * Elements whose text never gets tiles: links and buttons (a tile is a
 * link), code and preformatted text, form controls, SVG and MathML, and
 * tiles already placed (marked with `data-ref-kind`).
 */
export const REF_SKIPPED_ELEMENTS: ReadonlySet<string> = new Set([
  "a",
  "button",
  "code",
  "kbd",
  "math",
  "option",
  "pre",
  "samp",
  "script",
  "select",
  "style",
  "svg",
  "textarea",
]);

/**
 * The class of the span that holds a tile with the punctuation touching it.
 * Style it `white-space: nowrap`.
 */
export const REF_GROUP_CLASS = "ref-group";

/** The attribute that marks a placed tile, so a second pass leaves it alone. */
export const REF_KIND_ATTRIBUTE = "data-ref-kind";

/* By node type rather than `instanceof`, so nodes from a frame count too. */
function isText(node: Node): node is Text {
  return node.nodeType === node.TEXT_NODE;
}

function isElement(node: Node): node is Element {
  return node.nodeType === node.ELEMENT_NODE;
}

/** Elements a caller also wants left alone, such as mentions. */
export type RefSkip = (element: Element) => boolean;

function isSkipped(element: Element, skip: RefSkip): boolean {
  return (
    REF_SKIPPED_ELEMENTS.has(element.localName.toLowerCase()) ||
    element.hasAttribute(REF_KIND_ATTRIBUTE) ||
    skip(element)
  );
}

/** The text nodes under `root` that may hold keys, in document order. */
function textNodes(root: Node, skip: RefSkip): Text[] {
  const found: Text[] = [];

  for (const child of Array.from(root.childNodes)) {
    if (isText(child)) {
      found.push(child);
    } else if (isElement(child) && !isSkipped(child, skip)) {
      found.push(...textNodes(child, skip));
    }
  }

  return found;
}

const SKIP_NOTHING: RefSkip = () => false;

function replaceKeys(
  text: Text,
  matches: readonly RefMatch[],
  createTile: (match: RefMatch) => Node,
): void {
  const document = text.ownerDocument;
  const value = text.data;
  const fragment = document.createDocumentFragment();
  let at = 0;

  for (const [position, match] of matches.entries()) {
    const end = match.index + match.label.length;
    const next = matches[position + 1]?.index ?? value.length;
    const before = openingPunctuation(value.slice(at, match.index));
    const after = closingPunctuation(value.slice(end, next));
    const start = match.index - before.length;
    const tile = createTile(match);

    if (start > at) fragment.append(value.slice(at, start));

    if (before === "" && after === "") {
      fragment.append(tile);
    } else {
      const group = document.createElement("span");

      group.className = REF_GROUP_CLASS;
      group.append(before, tile, after);
      group.normalize();
      fragment.append(group);
    }

    at = end + after.length;
  }

  if (at < value.length) fragment.append(value.slice(at));

  text.replaceWith(fragment);
}

/**
 * Replaces the keys in the text under `root` with the nodes `createTile`
 * makes, grouping touching punctuation in a `REF_GROUP_CLASS` span. Mark a
 * tile with `REF_KIND_ATTRIBUTE` so another pass skips it; `skip` leaves
 * out more elements. Returns how many tiles it placed.
 */
export function linkRefs(
  root: Node,
  pattern: RefPattern | null,
  createTile: (match: RefMatch) => Node,
  skip: RefSkip = SKIP_NOTHING,
): number {
  if (pattern === null) return 0;

  let placed = 0;

  for (const text of textNodes(root, skip)) {
    const matches = findRefs(text.data, pattern);

    if (matches.length > 0) {
      replaceKeys(text, matches, createTile);
      placed += matches.length;
    }
  }

  return placed;
}
