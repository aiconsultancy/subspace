import { safeHref } from "@/lib/markdown/safe-href.ts";

import { documentSchema } from "./markdown.ts";

import type { EditorView } from "prosemirror-view";

const link = documentSchema.marks.link;

export function linkTarget(view: EditorView) {
  const { doc, selection } = view.state;
  const { $from, $to, from, to } = selection;
  const valid = $from.sameParent($to) && $from.parent.type.allowsMarkType(link);

  const target = { view, doc, valid, from, to, previous: null };

  if (!valid) return target;

  // A single link may span several text nodes with different emphasis.
  const { parent, parentOffset } = $from;
  let child = parent.childAfter(parentOffset);
  let mark = link.isInSet(child.node?.marks ?? []);

  if (!mark && selection.empty) {
    child = parent.childBefore(parentOffset);
    mark = link.isInSet(child.node?.marks ?? []);
  }

  if (!mark || !child.node) return target;

  let start = child.offset;
  let end = start + child.node.nodeSize;

  for (let index = child.index - 1; index >= 0; index--) {
    const before = parent.child(index);

    if (!mark.isInSet(before.marks)) break;
    start -= before.nodeSize;
  }

  for (let index = child.index + 1; index < parent.childCount; index++) {
    const after = parent.child(index);

    if (!mark.isInSet(after.marks)) break;
    end += after.nodeSize;
  }

  const position = $from.start();

  if (to > position + end) return target;

  return {
    ...target,
    previous: mark,
    from: position + start,
    to: position + end,
  };
}

export type LinkTarget = ReturnType<typeof linkTarget>;

export function linkAddress(input: string) {
  const href = safeHref(input);

  return href && !/[\s<>\\]/u.test(href) ? href : null;
}

export function changeLink(
  { view, doc, from, to, previous }: LinkTarget,
  href: string | null,
) {
  if (!view.editable || view.state.doc !== doc) return;
  const tr = view.state.tr;

  if (href === null) {
    tr.removeMark(from, to, link);
  } else {
    const mark = link.create({ ...previous?.attrs, href });

    if (from === to)
      tr.replaceSelectionWith(documentSchema.text(href, [mark]), false);
    else tr.addMark(from, to, mark);
  }

  view.dispatch(tr);
}
