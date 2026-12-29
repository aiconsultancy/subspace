import { highlightTree, tagHighlighter, tags } from "@lezer/highlight";
import { parser as javascript } from "@lezer/javascript";
import { parser as json } from "@lezer/json";
import { parser as python } from "@lezer/python";
import { parser as rust } from "@lezer/rust";

const typescript = javascript.configure({ dialect: "ts" });

const highlighter = tagHighlighter([
  { tag: [tags.keyword, tags.typeName], class: "text-tone-magenta" },
  { tag: tags.comment, class: "text-muted-foreground" },
  { tag: tags.string, class: "text-success" },
  { tag: [tags.number, tags.bool, tags.atom], class: "text-warning" },
  {
    tag: [tags.definition(tags.variableName), tags.propertyName],
    class: "text-tone-blue",
  },
]);

const languages = new Map([
  ["js", javascript],
  ["javascript", javascript],
  ["jsx", javascript.configure({ dialect: "jsx" })],
  ["ts", typescript],
  ["typescript", typescript],
  ["tsx", javascript.configure({ dialect: "ts jsx" })],
  ["py", python],
  ["python", python],
  ["rs", rust],
  ["rust", rust],
  ["json", json],
]);

export interface CodeSpan {
  readonly start: number;
  readonly text: string;
  readonly style: string;
}

/**
 * Lezer supplies offsets, never HTML. Keep the gaps as well as tokens so
 * passage marks and selections always refer to the original text. Avoid
 * parsing very large blocks or making a DOM element for every punctuation mark.
 */
export function codeSpans(source: string, language: string) {
  const parser = languages.get(language);

  if (!parser || source.length > 50_000) return null;

  const spans: CodeSpan[] = [];
  let start = 0;

  function append(end: number, style: string) {
    if (end > start)
      spans.push({ start, text: source.slice(start, end), style });
    start = end;
  }

  try {
    highlightTree(parser.parse(source), highlighter, (from, to, style) => {
      append(from, "");
      append(to, style);
    });
  } catch {
    // Code is often incomplete. A parser limit must never hide the document.
    return null;
  }

  append(source.length, "");

  return spans;
}
