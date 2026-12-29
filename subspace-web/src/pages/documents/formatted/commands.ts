import {
  baseKeymap,
  setBlockType,
  toggleMark,
  wrapIn,
} from "prosemirror-commands";
import { history, redo, undo } from "prosemirror-history";
import { keymap } from "prosemirror-keymap";
import {
  liftListItem,
  splitListItem,
  wrapInList,
} from "prosemirror-schema-list";
import { EditorState } from "prosemirror-state";

import { documentSchema, parseDocument } from "./markdown.ts";

import type { NodeType } from "prosemirror-model";
import type { Command } from "prosemirror-state";

// A second press lifts selected items. Switching styles keeps all of
// the list's items and any nested lists intact.
function toggleList(type: NodeType): Command {
  return (state, dispatch) => {
    const { $from, $to } = state.selection;

    for (let depth = $from.sharedDepth($to.pos); depth > 0; depth--) {
      const node = $from.node(depth);

      if (node.type === type)
        return liftListItem(documentSchema.nodes.list_item)(state, dispatch);

      if (
        node.type === documentSchema.nodes.ordered_list ||
        node.type === documentSchema.nodes.bullet_list
      ) {
        dispatch?.(
          state.tr.setNodeMarkup($from.before(depth), type, {
            tight: node.attrs["tight"] === true,
          }),
        );

        return true;
      }
    }

    return wrapInList(type, { tight: true })(state, dispatch);
  };
}

const bold = toggleMark(documentSchema.marks.strong);
const italic = toggleMark(documentSchema.marks.em);

export const actions: [string, Command][] = [
  ["Bold", bold],
  ["Italic", italic],
  ["Code", toggleMark(documentSchema.marks.code)],
  ["Heading", setBlockType(documentSchema.nodes.heading, { level: 2 })],
  ["Paragraph", setBlockType(documentSchema.nodes.paragraph)],
  ["Quote", wrapIn(documentSchema.nodes.blockquote)],
  ["Bullet list", toggleList(documentSchema.nodes.bullet_list)],
  ["Numbered list", toggleList(documentSchema.nodes.ordered_list)],
  ["Undo", undo],
  ["Redo", redo],
];

export function createState(value: string) {
  return EditorState.create({
    doc: parseDocument(value),
    plugins: [
      history(),
      keymap({
        Enter: splitListItem(documentSchema.nodes.list_item),
        "Mod-b": bold,
        "Mod-i": italic,
        "Mod-z": undo,
        "Mod-Shift-z": redo,
        "Mod-y": redo,
      }),
      keymap(baseKeymap),
    ],
  });
}
