import MarkdownIt from "markdown-it";
import {
  MarkdownParser,
  MarkdownSerializer,
  defaultMarkdownParser,
  defaultMarkdownSerializer,
  schema,
} from "prosemirror-markdown";
import { Schema } from "prosemirror-model";
import type { NodeSpec } from "prosemirror-model";

function cell(tag: "th" | "td"): NodeSpec {
  return {
    content: "inline*",
    attrs: { align: { default: null } },
    toDOM: (node) => [tag, { align: node.attrs["align"] as unknown }, 0],
  };
}

// Editing must never fetch image URLs or turn pasted links into navigation.
function withTables<N extends string, M extends string>(base: Schema<N, M>) {
  return new Schema<N | "table" | "row" | "td" | "th", M>({
    nodes: base.spec.nodes
      .update("image", {
        ...schema.nodes.image.spec,
        toDOM: (node) => [
          "span",
          { class: "text-muted-foreground" },
          `[Image: ${String(node.attrs["alt"] ?? "untitled")}]`,
        ],
      })
      .append({
        table: {
          group: "block",
          content: "row+",
          toDOM: () => ["table", ["tbody", 0]],
        },
        row: { content: "(th | td)+", toDOM: () => ["tr", 0] },
        th: cell("th"),
        td: cell("td"),
      }),
    marks: base.spec.marks.update("link", {
      ...schema.marks.link.spec,
      toDOM: () => ["span", { class: "underline" }, 0],
    }),
  });
}

export const documentSchema = withTables(schema);

const parser = new MarkdownParser(
  documentSchema,
  new MarkdownIt("commonmark", { html: false }).enable("table"),
  {
    ...defaultMarkdownParser.tokens,
    table: { block: "table" },
    thead: { ignore: true },
    tbody: { ignore: true },
    tr: { block: "row" },
    th: {
      block: "th",
      getAttrs: (token) => ({
        align: String(token.attrGet("style")).split(":")[1] ?? null,
      }),
    },
    td: {
      block: "td",
      getAttrs: (token) => ({
        align: String(token.attrGet("style")).split(":")[1] ?? null,
      }),
    },
  },
);

const serializer = new MarkdownSerializer(
  {
    ...defaultMarkdownSerializer.nodes,
    table(state, table) {
      for (let index = 0; index < table.childCount; index++) {
        const row = table.child(index);
        state.write("|");
        const separators: string[] = [];

        for (let i = 0; i < row.childCount; i++) {
          const column = row.child(i);
          const align: unknown = column.attrs["align"];
          let rule = "---";

          if (align === "center") rule = ":---:";

          if (align === "right") rule = "---:";

          if (align === "left") rule = ":---";
          separators.push(rule);

          // Escape pipes after rendering so inline code and link targets cannot
          // accidentally create a second column.
          const paragraph = documentSchema.nodes.paragraph.create(
            null,
            column.content,
          );

          const content = defaultMarkdownSerializer.serialize(
            documentSchema.nodes.doc.create(null, paragraph),
          );

          state.write(
            ` ${content.replaceAll("|", String.raw`\|`).replaceAll("\n", " ")} |`,
          );
        }

        state.ensureNewLine();

        if (index === 0) {
          state.write(`| ${separators.join(" | ")} |`);
          state.ensureNewLine();
        }
      }

      state.closeBlock(table);
    },
  },
  defaultMarkdownSerializer.marks,
);

export function parseDocument(text: string) {
  return parser.parse(text);
}

export function printDocument(doc: ReturnType<typeof parseDocument>) {
  return serializer.serialize(doc);
}
