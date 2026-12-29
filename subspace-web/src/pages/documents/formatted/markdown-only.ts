import MarkdownIt from "markdown-it";

import type { Env } from "markdown-it";

// Inspect tokens only. Never render HTML. Let Markdown's own block rules
// distinguish definitions and tasks from examples inside code fences.
// Keep these checks in step with the schema and serializer in markdown.ts.
// The scanner also recognises syntax that the formatted editor cannot represent.
const scanner = new MarkdownIt("commonmark").enable(["table", "strikethrough"]);

export function markdownOnlyReason(source: string): string | null {
  const environment: Env = {};
  const tokens = scanner.parse(source, environment);

  if (environment.references !== undefined) return "reference definitions";

  for (const [index, token] of tokens.entries()) {
    if (token.type === "html_block") return "raw HTML";

    if (token.type !== "inline") continue;

    if (
      tokens[index - 2]?.type === "list_item_open" &&
      /^\[[ xX]\](?:\s|$)/u.test(token.content)
    )
      return "task lists";

    for (const child of token.children ?? []) {
      if (child.type === "html_inline") return "raw HTML";

      if (child.type === "s_open") return "strikethrough";
    }
  }

  return null;
}
