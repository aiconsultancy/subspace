import { MARKDOWN_CLASSES } from "@/lib/markdown/markdown-parser.ts";

import type { TextRange } from "@/lib/markdown/source-positions.ts";

export interface SelectedText {
  readonly range: Range;
  /** Its place in the rendered text; null when it starts or ends in a picture. */
  readonly text: TextRange | null;
}

/** Whether `range` holds any of an image, a diagram or the text of one. */
function selectsPicture(range: Range, picture: Element) {
  if (!range.intersectsNode(picture)) return false;

  const inside = document.createRange();

  inside.selectNode(picture);

  if (range.comparePoint(picture, 0) < 0)
    inside.setStart(range.startContainer, range.startOffset);

  if (range.comparePoint(picture, picture.childNodes.length) > 0)
    inside.setEnd(range.endContainer, range.endOffset);

  return (
    inside.toString().trim() !== "" ||
    [picture, ...picture.querySelectorAll("img")].some(
      (node) => node.localName === "img" && inside.intersectsNode(node),
    )
  );
}

/** The place in the text of a boundary in `part`, or else of the part's own edge. */
function placeIn(
  part: HTMLElement,
  { node, offset, edge }: { node: Node; offset: number; edge: "start" | "end" },
) {
  const start = Number(part.dataset["text"]);
  const whole = part.dataset["end"];

  if (whole === undefined && node === part.firstChild) return start + offset;

  if (node === part ? offset === 0 : edge === "start") return start;

  return whole === undefined ? start + part.textContent.length : Number(whole);
}

/** Whether `node` comes after `other` in the page. */
function follows(node: Node, other: Node) {
  const range = document.createRange();

  range.selectNode(node);

  return range.comparePoint(other, 0) < 0;
}

/**
 * What is selected in `root`, which `MarkedRun` drew; null for nothing. A
 * selection that goes on outside `root`, as three clicks on its last
 * paragraph make, counts as far as `root` goes.
 */
export function selectedText(
  root: HTMLElement,
  selection: Selection | null,
): SelectedText | null {
  if (
    !selection ||
    selection.isCollapsed ||
    !root.contains(selection.anchorNode)
  )
    return null;

  const range = selection.getRangeAt(0);

  const parts = [...root.querySelectorAll<HTMLElement>("[data-text]")].filter(
    (part) => range.intersectsNode(part),
  );

  const pictures = [
    ...root.querySelectorAll(`img, figure, .${MARKDOWN_CLASSES.imageLink}`),
  ].filter(
    (picture) =>
      picture.closest("[data-text]") === null &&
      picture.querySelector("[data-text]") === null &&
      selectsPicture(range, picture),
  );

  const [first] = parts;
  const last = parts.at(-1);

  if (!first || !last)
    return pictures.length === 0 ? null : { range, text: null };

  // A picture between two texts is in the Markdown between them.
  if (
    pictures.some(
      (picture) => follows(first, picture) || follows(picture, last),
    )
  )
    return { range, text: null };

  const text = {
    start: placeIn(first, {
      node: range.startContainer,
      offset: range.startOffset,
      edge: "start",
    }),
    end: placeIn(last, {
      node: range.endContainer,
      offset: range.endOffset,
      edge: "end",
    }),
  };

  return text.start < text.end ? { range, text } : null;
}
