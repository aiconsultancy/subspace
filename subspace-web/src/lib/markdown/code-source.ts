import type { Cut } from "./source-cuts.ts";
import type { Tokens } from "marked";

/** Recover tabs the list lexer expanded, keeping any partial tab at the indent as spaces. */
function restoreLeadingTabs(line: string, written: string): string {
  if (!written.includes("\t")) return line;

  const spaces = /^ +/u.exec(line)?.[0] ?? "";
  const suffix = line.slice(spaces.length);

  if (spaces === "" || suffix.startsWith("\t") || !written.endsWith(suffix))
    return line;

  const prefix = written.slice(0, written.length - suffix.length);
  const [, indent] = /(?:^|> ?)([ \t]*)$/u.exec(prefix) ?? [];

  if (indent === undefined || !indent.includes("\t")) return line;

  const columns = [0];
  let column = 0;

  for (const char of indent) {
    column += char === "\t" ? 4 - (column % 4) : 1;
    columns.push(column);
  }

  const start = column - spaces.length;

  if (start < 0) return line;

  const first = columns.findIndex((place) => place >= start);

  return `${" ".repeat((columns[first] ?? start) - start)}${indent.slice(first)}${suffix}`;
}

/** Positions of a code line's unchanged suffix, after the lexer removed its indent. */
function linePlaces(shown: string, written: string, start: number): number[] {
  const offset = written.length - shown.length;
  let first = shown.length;

  while (first > 0 && shown[first - 1] === written[offset + first - 1]) first--;

  if (/[^ \t]/u.test(shown.slice(0, first))) first = shown.length;

  return Array.from({ length: shown.length }, (_, column) =>
    column >= first ? start + offset + column : -1,
  );
}

/** Recover a trimmed end of an unclosed fence's final payload line. */
function restoreTrailingSpace(line: string, written: string, end: number) {
  const content = line.trimStart();
  const tail = written.slice(end);

  return content !== "" &&
    written.slice(0, end).endsWith(content) &&
    /^[ \t]+$/u.test(tail)
    ? line + tail
    : line;
}

/** Code with its original tabs and mapped LF line endings, without container markers. */
export function recoverCode(
  token: Tokens.Code,
  raw: Cut,
  source: string,
): Cut | null {
  const first = raw.at.find((at) => at !== -1);

  if (first === undefined) return null;

  const fenced = token.codeBlockStyle !== "indented";

  const openingEnd = fenced
    ? source.indexOf("\n", first)
    : source.lastIndexOf("\n", first - 1);

  const lines = token.text.split("\n");

  // Drop only the split sentinel after a final LF. Earlier empty lines are code.
  if (lines.at(-1) === "") lines.pop();

  if (openingEnd === -1 && fenced) return null;

  const last = raw.at.findLast((at) => at !== -1) ?? first;
  const at: number[] = [];
  let start = openingEnd + 1;
  let text = "";

  for (const [index, line] of lines.entries()) {
    const end = source.indexOf("\n", start);
    const written = source.slice(start, end === -1 ? undefined : end);
    const edge = last - start + 1;

    const untrimmed =
      fenced && index === lines.length - 1 && edge > 0 && edge < written.length
        ? restoreTrailingSpace(line, written, edge)
        : line;

    const shown = restoreLeadingTabs(untrimmed, written);

    if (end === -1 && index + 1 < lines.length) return null;

    text += shown;

    for (const place of linePlaces(shown, written, start)) at.push(place);

    if (end === -1) break;

    text += "\n";
    at.push(end);
    start = end + 1;
  }

  // A quoted blank line can lose its final LF before it gets to the fence lexer.
  const finalEnd = source.indexOf("\n", start);

  if (
    fenced &&
    token.raw.endsWith("\n") &&
    finalEnd !== -1 &&
    finalEnd === raw.lineEnd
  ) {
    text += "\n";
    at.push(finalEnd);
  }

  return { text, at };
}
