import { tokeniseRefs } from "./ref-tokens.ts";

import type { RefMatch, RefPattern } from "./ref-pattern.ts";
import type { RefToken } from "./ref-tokens.ts";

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

/** The key, as written, on a key's span in rendered Markdown. */
export const REF_KEY_ATTRIBUTE = "data-ref-key";

/** The revision a key names, if any, on a key's span in rendered Markdown. */
export const REF_REVISION_ATTRIBUTE = "data-ref-revision";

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

/** Puts the tokens of `text` in its place: text as text, keys as tiles. */
function replaceKeys(
  text: Text,
  tokens: readonly RefToken[],
  createTile: (match: RefMatch) => Node,
): void {
  const document = text.ownerDocument;
  const fragment = document.createDocumentFragment();

  for (const token of tokens) {
    if (token.type === "text") {
      fragment.append(token.text);
    } else if (
      token.ref.kind === "pullRequest" ||
      (token.before === "" && token.after === "")
    ) {
      // A pull request can be wider than a phone, so it must be free to wrap.
      fragment.append(token.before, createTile(token.ref), token.after);
    } else {
      const group = document.createElement("span");

      group.className = REF_GROUP_CLASS;
      group.append(token.before, createTile(token.ref), token.after);
      group.normalize();
      fragment.append(group);
    }
  }

  text.replaceWith(fragment);
}

/**
 * Replaces the keys in the text under `root` with the nodes `createTile`
 * makes, grouping punctuation that touches a tile in a `REF_GROUP_CLASS`
 * span, except for a pull request's. Mark a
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
    const tokens = tokeniseRefs(text.data, pattern);
    const keys = tokens.filter((token) => token.type === "ref").length;

    if (keys > 0) {
      replaceKeys(text, tokens, createTile);
      placed += keys;
    }
  }

  return placed;
}
